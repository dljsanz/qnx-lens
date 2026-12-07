#include "resmgr_ctrl.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __QNX__
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/resmgr.h>
#endif

static qnxlens_rig_shm_t *g_shm = NULL;
static pthread_mutex_t g_ctrl_lock = PTHREAD_MUTEX_INITIALIZER;
static volatile bool g_running = false;
static pthread_t g_resmgr_tid;
static bool g_resmgr_started = false;

static void init_shm(void) {
    int fd = shm_open(QNXLENS_SHM_NAME, O_CREAT | O_RDWR, 0666);
    if (fd < 0) {
        perror("shm_open");
        return;
    }
    if (ftruncate(fd, (off_t)sizeof(qnxlens_rig_shm_t)) != 0) {
        perror("ftruncate");
        close(fd);
        return;
    }
    void *ptr = mmap(NULL, sizeof(qnxlens_rig_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (ptr == MAP_FAILED) {
        perror("mmap");
        return;
    }
    g_shm = (qnxlens_rig_shm_t *)ptr;
    if (g_shm->magic != QNXLENS_SHM_MAGIC) {
        memset(g_shm, 0, sizeof(*g_shm));
        g_shm->magic = QNXLENS_SHM_MAGIC;
        g_shm->version = 1;
        g_shm->active_fault = FAULT_NONE;
        g_shm->stall_delay_ms = 120;
        g_shm->brake_loop_hz = 50;
    }
}

void resmgr_ctrl_set_fault(qnxlens_fault_t fault, int stall_delay_ms) {
    pthread_mutex_lock(&g_ctrl_lock);
    if (g_shm) {
        g_shm->active_fault = (int32_t)fault;
        if (stall_delay_ms > 0) {
            g_shm->stall_delay_ms = stall_delay_ms;
        }
        if (fault == FAULT_NONE) {
            g_shm->deadline_misses = 0;
        }
    }
    pthread_mutex_unlock(&g_ctrl_lock);
}

qnxlens_fault_t resmgr_ctrl_get_fault(void) {
    qnxlens_fault_t f = FAULT_NONE;
    pthread_mutex_lock(&g_ctrl_lock);
    if (g_shm) f = (qnxlens_fault_t)g_shm->active_fault;
    pthread_mutex_unlock(&g_ctrl_lock);
    return f;
}

void resmgr_ctrl_emit_metrics_json(json_buf_t *jb) {
    pthread_mutex_lock(&g_ctrl_lock);
    int fault = g_shm ? g_shm->active_fault : FAULT_NONE;
    uint32_t hz = g_shm ? g_shm->brake_loop_hz : 50;
    uint64_t last_us = g_shm ? g_shm->brake_last_latency_us : 0;
    uint64_t p50_us = g_shm ? g_shm->brake_p50_us : 0;
    uint64_t p99_us = g_shm ? g_shm->brake_p99_us : 0;
    uint64_t misses = g_shm ? g_shm->deadline_misses : 0;
    uint64_t frames = g_shm ? g_shm->lidar_frames_total : 0;
    pthread_mutex_unlock(&g_ctrl_lock);

    jb_putc(jb, '{');
    jb_kv_str(jb, "active_fault", fault_to_name(fault), false);
    jb_kv_u64(jb, "brake_loop_hz", hz, true);
    jb_kv_u64(jb, "brake_last_latency_us", last_us, true);
    jb_kv_u64(jb, "brake_p50_us", p50_us, true);
    jb_kv_u64(jb, "brake_p99_us", p99_us, true);
    jb_kv_u64(jb, "deadline_misses", misses, true);
    jb_kv_u64(jb, "lidar_frames_total", frames, true);
    jb_kv_str(jb, "resmgr_device", QNXLENS_DEV_PATH, true);
    jb_putc(jb, '}');
}

#ifdef __QNX__
static int io_read_handler(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) return status;

    char buf[512];
    json_buf_t jb;
    jb_init(&jb, buf, sizeof(buf));
    resmgr_ctrl_emit_metrics_json(&jb);
    jb_putc(&jb, '\n');

    size_t nleft = (ocb->offset < (off_t)jb.len) ? (jb.len - (size_t)ocb->offset) : 0;
    size_t nbytes = (nleft < msg->i.nbytes) ? nleft : msg->i.nbytes;
    if (nbytes > 0) {
        MsgReply(ctp->rcvid, (int)nbytes, jb.data + ocb->offset, nbytes);
        ocb->offset += (off_t)nbytes;
    } else {
        MsgReply(ctp->rcvid, 0, NULL, 0);
    }
    return _RESMGR_NOREPLY;
}

static int io_write_handler(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_write_verify(ctp, msg, ocb, NULL);
    if (status != EOK) return status;

    char cmd[128];
    size_t to_read = msg->i.nbytes < sizeof(cmd) - 1 ? msg->i.nbytes : sizeof(cmd) - 1;
    if (resmgr_msgread(ctp, cmd, to_read, sizeof(msg->i)) < 0) {
        return errno;
    }
    cmd[to_read] = '\0';

    /* Accepts: "fault:stall_reply", "fault:ipc_deadlock", "fault:prio_inversion", "fault:cpu_hog", "fault:none" */
    const char *p = strstr(cmd, "fault:");
    const char *scenario = p ? (p + 6) : cmd;
    resmgr_ctrl_set_fault((qnxlens_fault_t)fault_from_name(scenario), 120);

    _IO_SET_WRITE_NBYTES(ctp, msg->i.nbytes);
    return EOK;
}

static void *resmgr_thread_fn(void *arg) {
    (void)arg;
    dispatch_t *dpp = dispatch_create();
    if (!dpp) {
        perror("dispatch_create(/dev/qnxlens)");
        return NULL;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    ifuncs.read = io_read_handler;
    ifuncs.write = io_write_handler;
    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, QNXLENS_DEV_PATH, _FTYPE_ANY, 0, &cfuncs, &ifuncs, &attr) == -1) {
        perror("resmgr_attach(/dev/qnxlens)");
        return NULL;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (g_running && ctp) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
    return NULL;
}
#endif

bool resmgr_ctrl_start(void) {
    pthread_mutexattr_t mattr;
    pthread_mutexattr_init(&mattr);
#ifdef PTHREAD_PRIO_INHERIT
    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);
#endif
    pthread_mutex_init(&g_ctrl_lock, &mattr);
    pthread_mutexattr_destroy(&mattr);

    init_shm();
    g_running = true;
#ifdef __QNX__
    if (pthread_create(&g_resmgr_tid, NULL, resmgr_thread_fn, NULL) == 0) {
        g_resmgr_started = true;
    }
#endif
    return true;
}

void resmgr_ctrl_stop(void) {
    g_running = false;
    if (g_resmgr_started) {
        pthread_cancel(g_resmgr_tid);
        pthread_join(g_resmgr_tid, NULL);
        g_resmgr_started = false;
    }
}
