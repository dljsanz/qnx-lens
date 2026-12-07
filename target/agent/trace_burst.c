#include "trace_burst.h"

#include <ctype.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define MAX_PENDING_SENDS 512
#define MAX_LATENCY_SAMPLES 4096

typedef struct {
    bool     used;
    uint64_t rcvid;
    int      pid;
    int      tid;
    double   ts_us;
} pending_send_t;

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int cmp_double(const void *a, const void *b) {
    double da = *(const double *)a;
    double db = *(const double *)b;
    return (da > db) - (da < db);
}

static double percentile_sorted(const double *arr, size_t n, double pct) {
    if (!arr || n == 0) return 0.0;
    size_t idx = (size_t)((pct / 100.0) * (double)(n - 1));
    if (idx >= n) idx = n - 1;
    return arr[idx];
}

/*
 * Parse traceprinter timestamps in official QNX 8.0 hex-cycle format ("t:0x2e71559de0")
 * as well as unit-suffixed decimal timestamps ("1234us", "12.3ms", "123456ns", "0.01s").
 */
static bool parse_trace_timestamp_us(const char *line, uint64_t cycles_per_sec, double *out_us) {
    const char *hex = strstr(line, "t:0x");
    if (!hex) hex = strstr(line, "t:0X");
    if (hex) {
        char *end = NULL;
        unsigned long long cyc = strtoull(hex + 2, &end, 16);
        if (end > hex + 2) {
            double cps = cycles_per_sec > 0 ? (double)cycles_per_sec : 1000000000.0;
            *out_us = ((double)cyc / cps) * 1000000.0;
            return true;
        }
    }

    const char *p = line;
    while (*p) {
        if ((p == line || isspace((unsigned char)p[-1]) || p[-1] == ':') &&
            isdigit((unsigned char)*p)) {
            char *end = NULL;
            double val = strtod(p, &end);
            if (end > p) {
                if (strncmp(end, "us", 2) == 0 && !isalnum((unsigned char)end[2])) {
                    *out_us = val;
                    return true;
                }
                if (strncmp(end, "ns", 2) == 0 && !isalnum((unsigned char)end[2])) {
                    *out_us = val / 1000.0;
                    return true;
                }
                if (strncmp(end, "ms", 2) == 0 && !isalnum((unsigned char)end[2])) {
                    *out_us = val * 1000.0;
                    return true;
                }
                if (end[0] == 's' && !isalnum((unsigned char)end[1])) {
                    *out_us = val * 1000000.0;
                    return true;
                }
            }
        }
        p++;
    }
    return false;
}

static bool extract_kv_int(const char *line, const char *prefix, int *out) {
    const char *p = strstr(line, prefix);
    if (!p) return false;
    p += strlen(prefix);
    if (!isdigit((unsigned char)*p)) return false;
    *out = atoi(p);
    return true;
}

static bool extract_kv_hex(const char *line, const char *prefix, uint64_t *out) {
    const char *p = strstr(line, prefix);
    if (!p) return false;
    p += strlen(prefix);
    char *end = NULL;
    unsigned long long val = strtoull(p, &end, 0);
    if (end == p) return false;
    *out = (uint64_t)val;
    return true;
}

static void record_line(const char *line,
                        uint64_t *cycles_per_sec,
                        trace_burst_stats_t *st,
                        pending_send_t *pending,
                        double *samples,
                        size_t *sample_count) {
    if (!line || line[0] == '\0') return;

    /* Header line: "  TRACE_CYCLES_PER_SEC:: 999600000" */
    const char *cps_tag = strstr(line, "TRACE_CYCLES_PER_SEC::");
    if (cps_tag) {
        cps_tag += strlen("TRACE_CYCLES_PER_SEC::");
        while (*cps_tag && isspace((unsigned char)*cps_tag)) cps_tag++;
        unsigned long long v = strtoull(cps_tag, NULL, 10);
        if (v > 0) *cycles_per_sec = (uint64_t)v;
        return;
    }

    /* Count actual kernel event lines (t:...) */
    if (strstr(line, "t:") == NULL && strstr(line, "CPU:") == NULL) {
        return;
    }
    st->total_events++;

    if (strstr(line, "THRUNNING")) {
        st->context_switches++;
    }

    bool is_ker_call = (strstr(line, "KER_CALL") != NULL || strstr(line, "KER_EXIT") == NULL);
    bool is_snd_msg = (strstr(line, "SND_MESSAGE") != NULL);
    bool is_ker_send = (strstr(line, "MSG_SENDV") != NULL && is_ker_call);
    bool is_ker_recv = ((strstr(line, "MSG_RECEIVEV") != NULL || strstr(line, "MSG_RECEIVEPULSEV") != NULL) && is_ker_call);
    bool is_ker_reply = (strstr(line, "MSG_REPLYV") != NULL && is_ker_call);
    bool is_pulse = (strstr(line, "SND_PULSE") != NULL || strstr(line, "REC_PULSE") != NULL);

    if (is_ker_send) st->msg_sendv++;
    else if (is_ker_recv) st->msg_receivev++;
    else if (is_ker_reply) st->msg_replyv++;
    else if (is_pulse) st->pulses++;

    /* Pair SND_MESSAGE (rcvid) -> MSG_REPLYV (rcvid), or fallback MSG_SENDV -> MSG_REPLYV (pid/tid) */
    if (!is_snd_msg && !is_ker_send && !is_ker_reply) return;

    double ts_us = 0.0;
    if (!parse_trace_timestamp_us(line, *cycles_per_sec, &ts_us)) return;

    uint64_t rcvid = 0;
    bool has_rcvid = extract_kv_hex(line, "rcvid:", &rcvid);
    int pid = 0;
    int tid = 1;
    (void)extract_kv_int(line, "pid:", &pid);
    if (pid == 0) (void)extract_kv_int(line, "pid=", &pid);
    (void)extract_kv_int(line, "tid:", &tid);
    if (tid == 1) (void)extract_kv_int(line, "tid=", &tid);

    if (is_snd_msg || (is_ker_send && pid > 0)) {
        int free_idx = -1;
        for (int i = 0; i < MAX_PENDING_SENDS; ++i) {
            if (pending[i].used &&
                ((has_rcvid && rcvid != 0 && pending[i].rcvid == rcvid) ||
                 (!has_rcvid && pid > 0 && pending[i].pid == pid && pending[i].tid == tid))) {
                pending[i].ts_us = ts_us;
                return;
            }
            if (!pending[i].used && free_idx < 0) free_idx = i;
        }
        if (free_idx >= 0) {
            pending[free_idx].used = true;
            pending[free_idx].rcvid = has_rcvid ? rcvid : 0;
            pending[free_idx].pid = pid;
            pending[free_idx].tid = tid;
            pending[free_idx].ts_us = ts_us;
        }
    } else if (is_ker_reply) {
        int client_pid = 0;
        int client_tid = 0;
        bool has_client = extract_kv_int(line, "client_pid:", &client_pid) ||
                          extract_kv_int(line, "cpid:", &client_pid) ||
                          extract_kv_int(line, "cpid=", &client_pid);
        (void)extract_kv_int(line, "ctid:", &client_tid);

        int match_idx = -1;
        for (int i = 0; i < MAX_PENDING_SENDS; ++i) {
            if (!pending[i].used) continue;
            if (has_rcvid && rcvid != 0 && pending[i].rcvid == rcvid) {
                match_idx = i;
                break;
            }
            if (!has_rcvid && has_client && pending[i].pid == client_pid &&
                (client_tid == 0 || pending[i].tid == client_tid)) {
                match_idx = i;
                break;
            }
        }

        if (match_idx >= 0) {
            double delta = ts_us - pending[match_idx].ts_us;
            pending[match_idx].used = false;
            if (delta >= 0.0 && delta < 5000000.0 && *sample_count < MAX_LATENCY_SAMPLES) {
                samples[(*sample_count)++] = delta;
            }
        }
    }
}

static void finalize_percentiles(trace_burst_stats_t *st, double *samples, size_t sample_count) {
    st->paired_ipc_samples = sample_count;
    if (sample_count == 0) {
        st->p50_us = 0.0;
        st->p95_us = 0.0;
        st->p99_us = 0.0;
        st->max_us = 0.0;
        return;
    }
    qsort(samples, sample_count, sizeof(double), cmp_double);
    st->p50_us = percentile_sorted(samples, sample_count, 50.0);
    st->p95_us = percentile_sorted(samples, sample_count, 95.0);
    st->p99_us = percentile_sorted(samples, sample_count, 99.0);
    st->max_us = samples[sample_count - 1];
}

void trace_burst_parse_text(const char *text, trace_burst_stats_t *out) {
    memset(out, 0, sizeof(*out));
    if (!text) return;

    uint64_t cycles_per_sec = 1000000000ULL;
    pending_send_t pending[MAX_PENDING_SENDS];
    memset(pending, 0, sizeof(pending));

    double *samples = (double *)malloc(MAX_LATENCY_SAMPLES * sizeof(double));
    if (!samples) return;
    size_t sample_count = 0;

    const char *p = text;
    char line[512];
    while (*p) {
        const char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        if (len >= sizeof(line)) len = sizeof(line) - 1;
        memcpy(line, p, len);
        line[len] = '\0';
        record_line(line, &cycles_per_sec, out, pending, samples, &sample_count);
        if (!nl) break;
        p = nl + 1;
    }

    finalize_percentiles(out, samples, sample_count);
    free(samples);
}

#ifdef __QNX__
static const char *find_traceprinter_bin(void) {
    const char *candidates[] = {
        "/usr/bin/traceprinter",
        "/system/bin/traceprinter",
        "/tmp/traceprinter",
        "traceprinter"
    };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); ++i) {
        if (candidates[i][0] != '/' || access(candidates[i], X_OK) == 0) {
            return candidates[i];
        }
    }
    return "traceprinter";
}
#endif

bool trace_burst_capture_json(const char *req_id, int duration_ms, json_buf_t *jb) {
    if (duration_ms < 200) duration_ms = 200;
    if (duration_ms > 3000) duration_ms = 3000;
    int secs = (duration_ms + 999) / 1000;

    trace_burst_stats_t st;
    memset(&st, 0, sizeof(st));

#ifdef __QNX__
    char cmd[256];
    snprintf(cmd, sizeof(cmd), "tracelogger -n 1 -s %d -f /tmp/qnxlens_burst.kev >/dev/null 2>&1", secs);
    int rc = system(cmd);
    if (rc == 0) {
        char pcmd[256];
        snprintf(pcmd, sizeof(pcmd), "%s -f /tmp/qnxlens_burst.kev 2>/dev/null", find_traceprinter_bin());
        FILE *fp = popen(pcmd, "r");
        if (fp) {
            uint64_t cycles_per_sec = 1000000000ULL;
            pending_send_t pending[MAX_PENDING_SENDS];
            memset(pending, 0, sizeof(pending));
            double *samples = (double *)malloc(MAX_LATENCY_SAMPLES * sizeof(double));
            size_t sample_count = 0;
            char line[512];
            while (samples && fgets(line, sizeof(line), fp) != NULL) {
                record_line(line, &cycles_per_sec, &st, pending, samples, &sample_count);
            }
            pclose(fp);
            if (samples) {
                finalize_percentiles(&st, samples, sample_count);
                free(samples);
            }
        }
    }
#else
    (void)secs;
#endif

    jb_putc(jb, '{');
    jb_kv_i64(jb, "v", 1, false);
    jb_kv_str(jb, "type", "trace_summary", true);
    jb_kv_str(jb, "id", req_id ? req_id : "trace-0", true);
    jb_kv_u64(jb, "ts_ns", now_ns(), true);
    jb_kv_i64(jb, "duration_ms", duration_ms, true);
    jb_kv_u64(jb, "total_events", st.total_events, true);
    jb_kv_u64(jb, "context_switches", st.context_switches, true);

    jb_puts(jb, ",\"ipc_calls\":{");
    jb_kv_u64(jb, "msg_sendv", st.msg_sendv, false);
    jb_kv_u64(jb, "msg_receivev", st.msg_receivev, true);
    jb_kv_u64(jb, "msg_replyv", st.msg_replyv, true);
    jb_kv_u64(jb, "pulses", st.pulses, true);
    jb_putc(jb, '}');

    /* Real computed percentiles from paired SND_MESSAGE/MSG_SENDV -> MSG_REPLYV timestamps (0.0 if no pairs). */
    jb_puts(jb, ",\"ipc_latency_us\":{");
    jb_kv_dbl(jb, "p50", st.p50_us, false);
    jb_kv_dbl(jb, "p95", st.p95_us, true);
    jb_kv_dbl(jb, "p99", st.p99_us, true);
    jb_kv_dbl(jb, "max", st.max_us, true);
    jb_putc(jb, '}');

    jb_puts(jb, ",\"top_talkers\":[]");
    jb_putc(jb, '}');
    return true;
}
