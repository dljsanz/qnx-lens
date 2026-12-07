#ifndef QNX_LENS_TRACE_BURST_H
#define QNX_LENS_TRACE_BURST_H

#include "json_buf.h"
#include <stdbool.h>
#include <stdint.h>

typedef struct {
    uint64_t total_events;
    uint64_t context_switches;
    uint64_t msg_sendv;
    uint64_t msg_receivev;
    uint64_t msg_replyv;
    uint64_t pulses;
    size_t   paired_ipc_samples;
    double   p50_us;
    double   p95_us;
    double   p99_us;
    double   max_us;
} trace_burst_stats_t;

/* Pure parser over traceprinter text output (portable & unit-tested on host and QNX). */
void trace_burst_parse_text(const char *text, trace_burst_stats_t *out);

/* Capture a tracelogger micro-burst on QNX 8.0 and emit real trace_summary JSON. */
bool trace_burst_capture_json(const char *req_id, int duration_ms, json_buf_t *jb);

#endif /* QNX_LENS_TRACE_BURST_H */
