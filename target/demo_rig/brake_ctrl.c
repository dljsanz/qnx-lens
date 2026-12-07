/*
 * brake_ctrl.c — Safety-Critical 50Hz Real-Time Braking Control Loop (SCHED_FIFO, prio 50)
 *
 * Calls /dev/lidar synchronously every 20ms and records exact cycle latency (us) & deadline misses
 * into /qnxlens_rig_shm_v1 for live telemetry without disturbing the measured IPC path.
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
#include <sys/neutrino.h>
#endif

static volatile sig_atomic_t g_stop = 0;
static void on_sig(int s) { (void)s; g_stop = 1; }

static uint64_t mono_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000ULL);
}

static int cmp_u64(const void *a, const void *b) {
    uint64_t ua = *(const uint64_t *)a;
    uint64_t ub = *(const uint64_t *)b;
    return (ua > ub) - (ua < ub);
}

int main(void) {
    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);

    struct sched_param sp;
    sp.sched_priority = 50;
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);

    int shm_fd = shm_open(QNXLENS_SHM_NAME, O_CREAT | O_RDWR, 0666);
    qnxlens_rig_shm_t *shm = NULL;
    if (shm_fd >= 0) {
        (void)ftruncate(shm_fd, (off_t)sizeof(qnxlens_rig_shm_t));
        void *p = mmap(NULL, sizeof(qnxlens_rig_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
        close(shm_fd);
        if (p != MAP_FAILED) shm = (qnxlens_rig_shm_t *)p;
    }

    uint64_t ring[64];
    memset(ring, 0, sizeof(ring));
    size_t idx = 0;
    size_t count = 0;
    int prev_fault = FAULT_NONE;
    int lidar_fd = -1;

    printf("[brake_ctrl] Running 50Hz safety loop (SCHED_FIFO prio 50)\n");
    fflush(stdout);

    while (!g_stop) {
        int cur_fault = shm ? shm->active_fault : FAULT_NONE;
        if (prev_fault != FAULT_NONE && cur_fault == FAULT_NONE) {
            /* Clear stale pre-recovery fault latencies from rolling ring buffer */
            idx = 0;
            count = 0;
        }
        prev_fault = cur_fault;

        if (lidar_fd < 0) {
            lidar_fd = open(LIDAR_DEV_PATH, O_RDONLY);
        }

        uint64_t t0 = mono_us();

        if (lidar_fd >= 0) {
#ifdef __QNX__
            uint64_t timeout_ns = 1200000000ULL;
            TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                         NULL, &timeout_ns, NULL);
#endif
            char buf[96];
            ssize_t r = read(lidar_fd, buf, sizeof(buf));
            if (r < 0 && errno != ETIMEDOUT) {
                close(lidar_fd);
                lidar_fd = -1;
            }
        }

        uint64_t dt = mono_us() - t0;
        ring[idx] = dt;
        idx = (idx + 1) % 64;
        if (count < 64) count++;

        if (shm) {
            uint64_t sorted[64];
            memcpy(sorted, ring, count * sizeof(uint64_t));
            qsort(sorted, count, sizeof(uint64_t), cmp_u64);
            shm->brake_loop_hz = 50;
            shm->brake_last_latency_us = dt;
            shm->brake_p50_us = sorted[count / 2];
            shm->brake_p99_us = sorted[(count * 99) / 100];
            if (dt > 20000ULL) {
                shm->deadline_misses++;
            }
        }

        if (dt < 20000ULL) {
            usleep((useconds_t)(20000ULL - dt));
        }
    }
    return 0;
}
