#include "procfs_probe.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifdef __QNX__
#include <devctl.h>
#include <sys/debug.h>
#include <sys/neutrino.h>
#include <sys/procfs.h>
#include <sys/states.h>
#endif

static const char *infer_role(const char *name) {
    if (!name) return "system";
    if (strstr(name, "procnto")) return "kernel";
    if (strstr(name, "brake_ctrl")) return "safety";
    if (strstr(name, "lidar_resmgr") || strstr(name, "qnx-lens-agent")) return "resmgr";
    if (strstr(name, "planner_node")) return "compute";
    if (strstr(name, "infotainment")) return "noncritical";
    return "system";
}

static const char *infer_resmgr_path(const char *name) {
    if (!name) return "";
    if (strstr(name, "lidar_resmgr")) return "/dev/lidar";
    if (strstr(name, "planner_node")) return "/dev/planner";
    if (strstr(name, "qnx-lens-agent")) return "/dev/qnxlens";
    return "";
}

#ifdef __QNX__
static const char *qnx_state_name(uint8_t st) {
    switch (st) {
        case STATE_DEAD:        return "DEAD";
        case STATE_RUNNING:     return "RUNNING";
        case STATE_READY:       return "READY";
        case STATE_STOPPED:     return "STOPPED";
        case STATE_SEND:        return "SEND";
        case STATE_RECEIVE:     return "RECEIVE";
        case STATE_REPLY:       return "REPLY";
        case STATE_WAITPAGE:    return "WAITPAGE";
        case STATE_SIGSUSPEND:  return "SIGSUSPEND";
        case STATE_SIGWAITINFO: return "SIGWAITINFO";
        case STATE_NANOSLEEP:   return "NANOSLEEP";
        case STATE_MUTEX:       return "MUTEX";
        case STATE_CONDVAR:     return "CONDVAR";
        case STATE_JOIN:        return "JOIN";
        case STATE_INTR:        return "INTR";
        case STATE_SEM:         return "SEM";
        case STATE_WAITCTX:     return "WAITCTX";
        default:                return "UNKNOWN";
    }
}

static const char *qnx_policy_name(int pol) {
    switch (pol) {
        case SCHED_FIFO:     return "FIFO";
        case SCHED_RR:       return "RR";
        case SCHED_OTHER:    return "OTHER";
        case SCHED_SPORADIC: return "SPORADIC";
        default:             return "UNKNOWN";
    }
}

bool procfs_probe_has_full_scope(void) {
    int fd = open("/proc/1/as", O_RDONLY);
    if (fd >= 0) {
        close(fd);
        return true;
    }
    return false;
}

static void emit_process_channels(json_buf_t *jb, int fd) {
    jb_puts(jb, ",\"channels\":[");
    int count = 0;
    if (devctl(fd, DCMD_PROC_CHANNELS, NULL, 0, &count) == EOK && count > 0) {
        if (count > 64) count = 64;
        procfs_channel chs[64];
        memset(chs, 0, sizeof(chs));
        int got = 0;
        if (devctl(fd, DCMD_PROC_CHANNELS, chs, (size_t)count * sizeof(procfs_channel), &got) == EOK) {
            if (got > count) got = count;
            for (int i = 0; i < got; ++i) {
                if (i > 0) jb_putc(jb, ',');
                jb_putc(jb, '{');
                jb_kv_i64(jb, "chid", chs[i].chid, false);
                jb_kv_u64(jb, "flags", (uint64_t)chs[i].flags, true);
                jb_kv_u64(jb, "send_queue", (uint64_t)chs[i].send_queue_depth, true);
                jb_kv_u64(jb, "receive_queue", (uint64_t)chs[i].receive_queue_depth, true);
                jb_kv_u64(jb, "reply_queue", (uint64_t)chs[i].reply_queue_depth, true);
                jb_putc(jb, '}');
            }
        }
    }
    jb_putc(jb, ']');
}

static void emit_process_threads(json_buf_t *jb, int fd) {
    jb_puts(jb, ",\"threads\":[");
    procfs_status st;
    memset(&st, 0, sizeof(st));
    st.tid = 1;
    int emitted = 0;

    /* Sparse TID iteration: QNX DCMD_PROC_TIDSTATUS returns requested tid or next existing tid */
    while (emitted < 64 && devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof(st), NULL) == EOK) {
        if (emitted > 0) jb_putc(jb, ',');
        jb_putc(jb, '{');
        jb_kv_i64(jb, "tid", st.tid, false);
        jb_kv_str(jb, "state", qnx_state_name(st.state), true);
        jb_kv_str(jb, "policy", qnx_policy_name(st.policy), true);
        jb_kv_i64(jb, "priority", st.priority, true);
        jb_kv_i64(jb, "real_priority", st.real_priority, true);
        jb_kv_i64(jb, "last_cpu", st.last_cpu, true);
        jb_kv_u64(jb, "sutime_ns", (uint64_t)st.sutime, true);

        jb_puts(jb, ",\"blocked\":{");
        if (st.state == STATE_SEND || st.state == STATE_REPLY) {
            jb_kv_str(jb, "kind", "connect", false);
            jb_kv_i64(jb, "pid", st.blocked.connect.pid, true);
            jb_kv_i64(jb, "chid", st.blocked.connect.chid, true);
            jb_kv_i64(jb, "coid", st.blocked.connect.coid, true);
            jb_kv_i64(jb, "scoid", st.blocked.connect.scoid, true);
        } else if (st.state == STATE_RECEIVE) {
            jb_kv_str(jb, "kind", "channel", false);
            jb_kv_i64(jb, "chid", st.blocked.channel.chid, true);
        } else if (st.state == STATE_MUTEX || st.state == STATE_CONDVAR || st.state == STATE_SEM) {
            char sync_hex[32];
            snprintf(sync_hex, sizeof(sync_hex), "0x%llx", (unsigned long long)st.blocked.sync.id);
            jb_kv_str(jb, "kind", "sync", false);
            jb_kv_str(jb, "sync_id", sync_hex, true);
        } else if (st.state == STATE_JOIN) {
            jb_kv_str(jb, "kind", "join", false);
            jb_kv_i64(jb, "tid", st.blocked.join.tid, true);
        } else {
            jb_kv_str(jb, "kind", "none", false);
        }
        jb_puts(jb, "}}");

        emitted++;
        st.tid++;
    }
    jb_putc(jb, ']');
}

void procfs_emit_processes_json(json_buf_t *jb) {
    jb_putc(jb, '[');
    DIR *dir = opendir("/proc");
    if (!dir) {
        jb_putc(jb, ']');
        return;
    }

    struct dirent *ent;
    int emitted = 0;
    while ((ent = readdir(dir)) != NULL && emitted < 48) {
        if (!isdigit((unsigned char)ent->d_name[0])) continue;
        char path[128];
        snprintf(path, sizeof(path), "/proc/%s/as", ent->d_name);
        int fd = open(path, O_RDONLY);
        if (fd < 0) continue;

        procfs_info pinfo;
        memset(&pinfo, 0, sizeof(pinfo));
        if (devctl(fd, DCMD_PROC_INFO, &pinfo, sizeof(pinfo), NULL) != EOK) {
            close(fd);
            continue;
        }

        struct {
            procfs_debuginfo info;
            char buff[PATH_MAX];
        } dname;
        memset(&dname, 0, sizeof(dname));
        const char *base_name = ent->d_name;
        if (devctl(fd, DCMD_PROC_MAPDEBUG_BASE, &dname, sizeof(dname), NULL) == EOK &&
            dname.info.path[0] != '\0') {
            const char *slash = strrchr(dname.info.path, '/');
            base_name = slash ? slash + 1 : dname.info.path;
        }

        if (emitted > 0) jb_putc(jb, ',');
        jb_putc(jb, '{');
        jb_kv_i64(jb, "pid", pinfo.pid, false);
        jb_kv_i64(jb, "ppid", pinfo.parent, true);
        jb_kv_u64(jb, "uid", (uint64_t)pinfo.uid, true);
        jb_kv_str(jb, "name", base_name, true);
        jb_kv_str(jb, "role", infer_role(base_name), true);
        const char *rmp = infer_resmgr_path(base_name);
        if (rmp[0] != '\0') {
            jb_kv_str(jb, "resmgr_path", rmp, true);
        }

        emit_process_channels(jb, fd);
        emit_process_threads(jb, fd);
        jb_putc(jb, '}');

        close(fd);
        emitted++;
    }
    closedir(dir);
    jb_putc(jb, ']');
}

#else
/* Non-QNX host build stub (kept solely for syntax checking outside QNX SDP) */
bool procfs_probe_has_full_scope(void) { return false; }
void procfs_emit_processes_json(json_buf_t *jb) {
    (void)infer_role;
    (void)infer_resmgr_path;
    jb_puts(jb, "[]");
}
#endif
