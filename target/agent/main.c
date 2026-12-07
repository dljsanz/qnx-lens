#include "aps_probe.h"
#include "fault_ipc.h"
#include "json_buf.h"
#include "procfs_probe.h"
#include "resmgr_ctrl.h"
#include "tcp_server.h"
#include "trace_burst.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/utsname.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    tcp_server_t srv;
    int interval_ms;
    bool aps_enabled;
    bool full_procfs;
    uint64_t seq;
    char arch[64];
    char qnx_ver[64];
    int cpus;
} agent_ctx_t;

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

static uint64_t realtime_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void send_ack(tcp_server_t *srv, const char *id, bool ok, const char *msg) {
    char raw[512];
    json_buf_t jb;
    jb_init(&jb, raw, sizeof(raw));
    jb_putc(&jb, '{');
    jb_kv_i64(&jb, "v", 1, false);
    jb_kv_str(&jb, "type", "ack", true);
    jb_kv_str(&jb, "id", id ? id : "", true);
    jb_kv_bool(&jb, "ok", ok, true);
    jb_kv_str(&jb, "message", msg ? msg : "", true);
    jb_putc(&jb, '}');
    tcp_server_send_line(srv, jb.data, jb.len);
}

static void handle_host_command(const char *line, void *user_ctx) {
    agent_ctx_t *ctx = (agent_ctx_t *)user_ctx;
    char cmd[64] = {0};
    char id[64] = {0};

    if (!jb_extract_str(line, "cmd", cmd, sizeof(cmd))) {
        return;
    }
    (void)jb_extract_str(line, "id", id, sizeof(id));

    if (strcmp(cmd, "inject_fault") == 0) {
        char scenario[64] = {0};
        int delay_ms = 120;
        (void)jb_extract_str(line, "scenario", scenario, sizeof(scenario));
        (void)jb_extract_int(line, "delay_ms", &delay_ms);
        resmgr_ctrl_set_fault((qnxlens_fault_t)fault_from_name(scenario), delay_ms);
        send_ack(&ctx->srv, id, true, scenario);
    } else if (strcmp(cmd, "clear_fault") == 0) {
        resmgr_ctrl_set_fault(FAULT_NONE, 120);
        send_ack(&ctx->srv, id, true, "fault_cleared");
    } else if (strcmp(cmd, "set_interval") == 0) {
        int iv = ctx->interval_ms;
        if (jb_extract_int(line, "interval_ms", &iv) && iv >= 100 && iv <= 2000) {
            ctx->interval_ms = iv;
            send_ack(&ctx->srv, id, true, "interval_updated");
        } else {
            send_ack(&ctx->srv, id, false, "interval_out_of_range");
        }
    } else if (strcmp(cmd, "capture_trace") == 0) {
        int dur = 1000;
        (void)jb_extract_int(line, "duration_ms", &dur);
        char tbuf[4096];
        json_buf_t tjb;
        jb_init(&tjb, tbuf, sizeof(tbuf));
        trace_burst_capture_json(id, dur, &tjb);
        tcp_server_send_line(&ctx->srv, tjb.data, tjb.len);
        send_ack(&ctx->srv, id, true, "trace_captured");
    } else if (strcmp(cmd, "ping") == 0) {
        send_ack(&ctx->srv, id, true, "pong");
    } else {
        send_ack(&ctx->srv, id, false, "unknown_cmd");
    }
}

int main(int argc, char **argv) {
    int port = 9876;
    int interval_ms = 200;

    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--interval") == 0 && i + 1 < argc) {
            interval_ms = atoi(argv[++i]);
        }
    }

    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    signal(SIGPIPE, SIG_IGN);

    agent_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.interval_ms = interval_ms;
    ctx.full_procfs = procfs_probe_has_full_scope();
    ctx.aps_enabled = aps_probe_init();
    ctx.cpus = (int)sysconf(_SC_NPROCESSORS_ONLN);
    if (ctx.cpus < 1) ctx.cpus = 1;

    struct utsname uts;
    if (uname(&uts) == 0) {
        snprintf(ctx.arch, sizeof(ctx.arch), "%.63s", uts.machine);
        snprintf(ctx.qnx_ver, sizeof(ctx.qnx_ver), "%.63s", uts.release);
    } else {
        snprintf(ctx.arch, sizeof(ctx.arch), "unknown");
        snprintf(ctx.qnx_ver, sizeof(ctx.qnx_ver), "8.0.0");
    }

    if (!ctx.full_procfs) {
        fprintf(stderr,
                "[qnx-lens-agent] WARNING: QNX 8.0 --secure-procfs restricts /proc/<pid>/as for UID %u.\n"
                "                 Run as root (`su root -c ./build/qnx-lens-agent`) for full IPC visibility.\n",
                (unsigned)geteuid());
    }

    resmgr_ctrl_start();
    if (!tcp_server_init(&ctx.srv, port)) {
        fprintf(stderr, "[qnx-lens-agent] Failed to bind TCP port %d\n", port);
        resmgr_ctrl_stop();
        return 1;
    }

    printf("[qnx-lens-agent] Listening on :%d | resmgr=%s | procfs=%s | aps=%s | cpus=%d\n",
           port, QNXLENS_DEV_PATH,
           ctx.full_procfs ? "full" : "self_only",
           ctx.aps_enabled ? "enabled" : "posix_rt_fallback",
           ctx.cpus);
    fflush(stdout);

    static char snap_storage[65536];
    json_buf_t jb;
    jb_init(&jb, snap_storage, sizeof(snap_storage));

    while (!g_stop) {
        tcp_server_poll(&ctx.srv, ctx.interval_ms, handle_host_command, &ctx);

        if (ctx.srv.client_fd >= 0) {
            jb_reset(&jb);
            jb_putc(&jb, '{');
            jb_kv_i64(&jb, "v", 1, false);
            jb_kv_str(&jb, "type", "snapshot", true);
            jb_kv_u64(&jb, "seq", ++ctx.seq, true);
            jb_kv_u64(&jb, "ts_ns", realtime_ns(), true);

            jb_puts(&jb, ",\"host\":{");
            jb_kv_str(&jb, "arch", ctx.arch, false);
            jb_kv_str(&jb, "qnx_ver", ctx.qnx_ver, true);
            jb_kv_str(&jb, "kernel", "procnto-smp-instr", true);
            jb_kv_i64(&jb, "cpus", ctx.cpus, true);
            jb_kv_bool(&jb, "aps_enabled", ctx.aps_enabled, true);
            jb_kv_str(&jb, "procfs_scope", ctx.full_procfs ? "full" : "self_only", true);
            jb_kv_str(&jb, "source_mode", "live_qnx", true);
            jb_kv_str(&jb, "resmgr_path", QNXLENS_DEV_PATH, true);
            jb_putc(&jb, '}');

            jb_puts(&jb, ",\"processes\":");
            procfs_emit_processes_json(&jb);

            jb_puts(&jb, ",\"aps\":");
            aps_emit_partitions_json(&jb);

            jb_puts(&jb, ",\"rig_metrics\":");
            resmgr_ctrl_emit_metrics_json(&jb);

            jb_putc(&jb, '}');

            if (!jb.overflow) {
                tcp_server_send_line(&ctx.srv, jb.data, jb.len);
            }
        }
    }

    tcp_server_close(&ctx.srv);
    resmgr_ctrl_stop();
    return 0;
}
