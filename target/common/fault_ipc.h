#ifndef QNX_LENS_FAULT_IPC_H
#define QNX_LENS_FAULT_IPC_H

#include <ctype.h>
#include <stdint.h>
#include <string.h>

#define QNXLENS_DEV_PATH    "/dev/qnxlens"
#define LIDAR_DEV_PATH      "/dev/lidar"
#define PLANNER_DEV_PATH    "/dev/planner"
#define QNXLENS_SHM_NAME    "/qnxlens_rig_shm_v1"

typedef enum {
    FAULT_NONE = 0,
    FAULT_STALL_REPLY = 1,
    FAULT_IPC_DEADLOCK = 2,
    FAULT_PRIO_INVERSION = 3,
    FAULT_CPU_HOG = 4
} qnxlens_fault_t;

typedef struct {
    uint32_t magic;
    uint32_t version;
    volatile int32_t active_fault;
    volatile int32_t stall_delay_ms;
    volatile uint32_t brake_loop_hz;
    volatile uint64_t brake_last_latency_us;
    volatile uint64_t brake_p50_us;
    volatile uint64_t brake_p99_us;
    volatile uint64_t deadline_misses;
    volatile uint64_t lidar_frames_total;
    volatile int32_t shutdown_requested;
} qnxlens_rig_shm_t;

#define QNXLENS_SHM_MAGIC 0x514E584CU /* 'QNXL' */

static inline const char *fault_to_name(int f) {
    switch (f) {
        case FAULT_STALL_REPLY:    return "stall_reply";
        case FAULT_IPC_DEADLOCK:   return "ipc_deadlock";
        case FAULT_PRIO_INVERSION: return "prio_inversion";
        case FAULT_CPU_HOG:        return "cpu_hog";
        case FAULT_NONE:
        default:                   return "none";
    }
}

/* Exact scenario name matcher (strips leading/trailing ASCII whitespace and \r\n). */
static inline int fault_from_name(const char *name) {
    if (!name) return FAULT_NONE;
    while (*name && isspace((unsigned char)*name)) name++;
    size_t len = strlen(name);
    while (len > 0 && isspace((unsigned char)name[len - 1])) len--;

    if (len == 4  && strncmp(name, "none", 4) == 0)           return FAULT_NONE;
    if (len == 11 && strncmp(name, "stall_reply", 11) == 0)   return FAULT_STALL_REPLY;
    if (len == 12 && strncmp(name, "ipc_deadlock", 12) == 0)  return FAULT_IPC_DEADLOCK;
    if (len == 14 && strncmp(name, "prio_inversion", 14) == 0) return FAULT_PRIO_INVERSION;
    if (len == 7  && strncmp(name, "cpu_hog", 7) == 0)        return FAULT_CPU_HOG;
    return FAULT_NONE;
}

#endif /* QNX_LENS_FAULT_IPC_H */
