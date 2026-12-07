/*
 * infotainment_hog.c — Non-Critical Infotainment Workload (Normal prio 12, Fault prio 25)
 *
 * Stays idle during normal operation. Under FAULT_CPU_HOG or FAULT_PRIO_INVERSION,
 * burns CPU cycles at medium priority (25) to starve low-priority mutex holders or
 * saturate its APS budget partition while safety-critical brake_ctrl remains protected.
 */
#include "../common/fault_ipc.h"

#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <sys/mman.h>
#include <unistd.h>

static volatile sig_atomic_t g_stop = 0;
static void on_sig(int s) { (void)s; g_stop = 1; }

int main(void) {
    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);

    int shm_fd = shm_open(QNXLENS_SHM_NAME, O_CREAT | O_RDWR, 0666);
    qnxlens_rig_shm_t *shm = NULL;
    if (shm_fd >= 0) {
        (void)ftruncate(shm_fd, (off_t)sizeof(qnxlens_rig_shm_t));
        void *p = mmap(NULL, sizeof(qnxlens_rig_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
        close(shm_fd);
        if (p != MAP_FAILED) shm = (qnxlens_rig_shm_t *)p;
    }

    struct sched_param sp;
    sp.sched_priority = 12;
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);

    printf("[infotainment_hog] Ready (idle prio 12; hog prio 25)\n");
    fflush(stdout);

    int elevated = 0;
    while (!g_stop) {
        int fault = shm ? shm->active_fault : FAULT_NONE;
        if (fault == FAULT_CPU_HOG || fault == FAULT_PRIO_INVERSION) {
            if (!elevated) {
                sp.sched_priority = 25;
                pthread_setschedparam(pthread_self(), SCHED_RR, &sp);
                elevated = 1;
            }
            volatile uint64_t spin = 0;
            for (int i = 0; i < 2000000; ++i) spin += (uint64_t)(i * 3);
            (void)spin;
        } else {
            if (elevated) {
                sp.sched_priority = 12;
                pthread_setschedparam(pthread_self(), SCHED_RR, &sp);
                elevated = 0;
            }
            usleep(50000);
        }
    }
    return 0;
}
