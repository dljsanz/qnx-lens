/*
 * planner_node.c — Mid-Priority Trajectory Planner & /dev/planner Resource Manager (prio 30)
 *
 * Polls /dev/lidar at 10Hz. When FAULT_IPC_DEADLOCK is active, holds an incoming /dev/planner
 * request from lidar_resmgr while synchronously reading /dev/lidar — forming a genuine
 * cross-process synchronous IPC deadlock cycle in QNX 8.0, bounded by QNX native
 * TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, 1500ms) so
 * clear_fault cleanly unwinds the cycle and restores the 50Hz brake loop in <1.5s.
 */
#include "../common/fault_ipc.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#ifdef __QNX__
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/resmgr.h>
#endif

static qnxlens_rig_shm_t *g_shm = NULL;
static int g_lidar_fd = -1;
static volatile sig_atomic_t g_stop = 0;
static void on_sig(int s) { (void)s; g_stop = 1; }

static void *planner_poll_thread(void *arg) {
    (void)arg;
    int poll_fd = -1;
    while (!g_stop) {
        if (poll_fd < 0) {
            poll_fd = open(LIDAR_DEV_PATH, O_RDONLY);
        }
        if (poll_fd >= 0) {
#ifdef __QNX__
            uint64_t timeout_ns = 1200000000ULL;
            TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                         NULL, &timeout_ns, NULL);
#endif
            char buf[96];
            if (read(poll_fd, buf, sizeof(buf)) < 0 && errno != ETIMEDOUT) {
                close(poll_fd);
                poll_fd = -1;
            }
        }
        usleep(100000);
    }
    if (poll_fd >= 0) close(poll_fd);
    return NULL;
}

#ifdef __QNX__
static int planner_io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int st = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;

    if (g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {
        /* Completes the synchronous cycle: lidar_resmgr -> planner_node -> lidar_resmgr.
           Reuses pre-opened g_lidar_fd so one-shot TimerTimeout arms _IO_READ MsgSend directly. */
        if (g_lidar_fd < 0) {
            g_lidar_fd = open(LIDAR_DEV_PATH, O_RDONLY);
        }
        if (g_lidar_fd >= 0) {
            while (!g_stop && g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {
                uint64_t timeout_ns = 1200000000ULL; /* 1200ms */
                TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                             NULL, &timeout_ns, NULL);
                char buf[64];
                ssize_t r = read(g_lidar_fd, buf, sizeof(buf));
                if (r >= 0) break;
                if (errno != ETIMEDOUT) {
                    close(g_lidar_fd);
                    g_lidar_fd = -1;
                    break;
                }
            }
        }
    }

    const char *resp = "PLAN_OK\n";
    size_t len = strlen(resp);
    if (len > msg->i.nbytes) len = msg->i.nbytes;
    MsgReply(ctp->rcvid, (int)len, resp, len);
    return _RESMGR_NOREPLY;
}
#endif

int main(void) {
    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);

    struct sched_param sp;
    sp.sched_priority = 30;
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);

    int shm_fd = shm_open(QNXLENS_SHM_NAME, O_CREAT | O_RDWR, 0666);
    if (shm_fd >= 0) {
        (void)ftruncate(shm_fd, (off_t)sizeof(qnxlens_rig_shm_t));
        void *p = mmap(NULL, sizeof(qnxlens_rig_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
        close(shm_fd);
        if (p != MAP_FAILED) g_shm = (qnxlens_rig_shm_t *)p;
    }

    /* Pre-open /dev/lidar before entering deadlock demo so TimerTimeout arms _IO_READ directly */
    g_lidar_fd = open(LIDAR_DEV_PATH, O_RDONLY);

    pthread_t poller;
    pthread_create(&poller, NULL, planner_poll_thread, NULL);

#ifdef __QNX__
    dispatch_t *dpp = dispatch_create();
    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 512;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.read = planner_io_read;
    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, PLANNER_DEV_PATH, _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr) == -1) {
        perror("resmgr_attach(/dev/planner)");
        return 1;
    }

    printf("[planner_node] Mounted %s (prio 30)\n", PLANNER_DEV_PATH);
    fflush(stdout);

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (!g_stop && ctp) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
#else
    while (!g_stop) usleep(100000);
#endif

    g_stop = 1;
    pthread_join(poller, NULL);
    return 0;
}
