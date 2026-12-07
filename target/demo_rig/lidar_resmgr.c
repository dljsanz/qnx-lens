/*
 * lidar_resmgr.c — QNX 8.0 Native User-Space Resource Manager (/dev/lidar)
 *
 * Demonstrates:
 *  - resmgr_attach() + dispatch_create() + iofunc_func_init()
 *  - Synchronous MsgSend / MsgReceive / MsgReply with automatic QNX priority inheritance
 *  - Explicit PTHREAD_PRIO_NONE mutex initialization (NOTE: unlike Linux, QNX Neutrino
 *    enables PTHREAD_PRIO_INHERIT by default on PTHREAD_MUTEX_INITIALIZER, so we must
 *    explicitly disable PI via pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_NONE)
 *    to reproduce genuine unmitigated priority inversion on real QNX 8.0!).
 *  - Recoverable cross-process IPC deadlock using QNX native TimerTimeout(CLOCK_MONOTONIC,
 *    _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, ...) so the deadlock cycle persists cleanly
 *    while FAULT_IPC_DEADLOCK is active and recovers in <1.5s once clear_fault is sent.
 */
#include "../common/fault_ipc.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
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
static pthread_mutex_t g_no_pi_lock;
static int g_planner_fd = -1;
static volatile sig_atomic_t g_stop = 0;

static void on_sig(int s) { (void)s; g_stop = 1; }

static void init_non_pi_mutex(void) {
    pthread_mutexattr_t mattr;
    pthread_mutexattr_init(&mattr);
    /*
     * CRITICAL QNX 8.0 DETAIL:
     * QNX Neutrino defaults mutexes to PTHREAD_PRIO_INHERIT. Setting PTHREAD_PRIO_NONE
     * intentionally disables priority inheritance so our Chaos Lab reproduces a real
     * textbook Mars-Pathfinder-style priority inversion on live QNX 8.0 hardware/QEMU.
     */
#ifdef PTHREAD_PRIO_NONE
    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_NONE);
#endif
    pthread_mutex_init(&g_no_pi_lock, &mattr);
    pthread_mutexattr_destroy(&mattr);
}

static void map_shm(void) {
    int fd = shm_open(QNXLENS_SHM_NAME, O_CREAT | O_RDWR, 0666);
    if (fd < 0) return;
    (void)ftruncate(fd, (off_t)sizeof(qnxlens_rig_shm_t));
    void *p = mmap(NULL, sizeof(qnxlens_rig_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p != MAP_FAILED) {
        g_shm = (qnxlens_rig_shm_t *)p;
    }
}

/* Low-priority background worker that holds the explicit PTHREAD_PRIO_NONE mutex */
static void *bg_calibration_worker(void *arg) {
    (void)arg;
    struct sched_param sp;
    sp.sched_priority = 10;
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);

    while (!g_stop) {
        if (g_shm && g_shm->active_fault == FAULT_PRIO_INVERSION) {
            pthread_mutex_lock(&g_no_pi_lock);
            volatile uint64_t acc = 0;
            for (int i = 0; i < 4000000 && !g_stop && g_shm->active_fault == FAULT_PRIO_INVERSION; ++i) {
                acc += (uint64_t)i;
            }
            (void)acc;
            pthread_mutex_unlock(&g_no_pi_lock);
        }
        usleep(5000);
    }
    return NULL;
}

#ifdef __QNX__
static int lidar_io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int st = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;

    int fault = g_shm ? g_shm->active_fault : FAULT_NONE;

    /* Lazily pre-open /dev/planner during normal operation so deadlock TimerTimeout arms _IO_READ directly */
    if (fault == FAULT_NONE && g_planner_fd < 0) {
        g_planner_fd = open(PLANNER_DEV_PATH, O_RDONLY);
    }

    if (fault == FAULT_STALL_REPLY) {
        int delay_ms = (g_shm && g_shm->stall_delay_ms > 0) ? g_shm->stall_delay_ms : 120;
        usleep((useconds_t)delay_ms * 1000U);
    } else if (fault == FAULT_IPC_DEADLOCK) {
        /*
         * Synchronous call into /dev/planner while planner_node waits on /dev/lidar -> true IPC deadlock!
         * CRITICAL QNX KERNEL NOTE: TimerTimeout() is one-shot per kernel call. Calling open() inside
         * the loop consumes TimerTimeout on procnto path resolution before _IO_CONNECT reaches /dev/planner.
         * By reusing a pre-opened FD (g_planner_fd), TimerTimeout arms the single _IO_READ MsgSend directly,
         * guaranteeing clean <1.2s unwind on clear_fault.
         */
        if (g_planner_fd < 0) {
            g_planner_fd = open(PLANNER_DEV_PATH, O_RDONLY);
        }
        if (g_planner_fd >= 0) {
            while (!g_stop && g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {
                uint64_t timeout_ns = 1200000000ULL; /* 1200ms */
                TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                             NULL, &timeout_ns, NULL);
                char tmp[32];
                ssize_t r = read(g_planner_fd, tmp, sizeof(tmp));
                if (r >= 0) break;
                if (errno != ETIMEDOUT) {
                    close(g_planner_fd);
                    g_planner_fd = -1;
                    break;
                }
            }
        }
    } else if (fault == FAULT_PRIO_INVERSION) {
        /* Blocks on explicit PTHREAD_PRIO_NONE mutex held by prio-10 bg_calibration_worker */
        pthread_mutex_lock(&g_no_pi_lock);
        pthread_mutex_unlock(&g_no_pi_lock);
    }

    char frame[96];
    uint64_t seq = g_shm ? ++g_shm->lidar_frames_total : 1;
    int len = snprintf(frame, sizeof(frame), "LIDAR_FRAME seq=%llu obstacle_m=14.82\n",
                       (unsigned long long)seq);
    size_t nbytes = ((size_t)len < msg->i.nbytes) ? (size_t)len : msg->i.nbytes;
    MsgReply(ctp->rcvid, (int)nbytes, frame, nbytes);
    return _RESMGR_NOREPLY;
}
#endif

int main(void) {
    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);
    init_non_pi_mutex();
    map_shm();

    /* Base priority 15 so QNX priority inheritance (15 -> 50 when brake_ctrl calls) is clearly visible */
    struct sched_param sp;
    sp.sched_priority = 15;
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);

    pthread_t bg_tid;
    pthread_create(&bg_tid, NULL, bg_calibration_worker, NULL);

#ifdef __QNX__
    dispatch_t *dpp = dispatch_create();
    if (!dpp) {
        perror("dispatch_create(/dev/lidar)");
        return 1;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 1024;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.read = lidar_io_read;
    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, LIDAR_DEV_PATH, _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr) == -1) {
        perror("resmgr_attach(/dev/lidar)");
        return 1;
    }

    printf("[lidar_resmgr] Mounted %s (base prio 15, non-PI chaos mutex ready)\n", LIDAR_DEV_PATH);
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
    pthread_join(bg_tid, NULL);
    pthread_mutex_destroy(&g_no_pi_lock);
    return 0;
}
