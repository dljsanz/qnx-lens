#include "json_buf.h"
#include "fault_ipc.h"
#include "trace_burst.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static void test_basic_serialization(void) {
    char raw[512];
    json_buf_t jb;
    jb_init(&jb, raw, sizeof(raw));

    jb_putc(&jb, '{');
    jb_kv_i64(&jb, "v", 1, false);
    jb_kv_str(&jb, "name", "brake\"ctrl\\qnx\n", true);
    jb_kv_u64(&jb, "sutime_ns", 182340000ULL, true);
    jb_kv_dbl(&jb, "usage_pct", 18.25, true);
    jb_kv_bool(&jb, "aps_enabled", true, true);
    jb_putc(&jb, '}');

    assert(!jb.overflow);
    assert(strstr(jb.data, "\"v\":1") != NULL);
    assert(strstr(jb.data, "\"name\":\"brake\\\"ctrl\\\\qnx\\n\"") != NULL);
    assert(strstr(jb.data, "\"sutime_ns\":182340000") != NULL);
    assert(strstr(jb.data, "\"usage_pct\":18.25") != NULL);
    assert(strstr(jb.data, "\"aps_enabled\":true") != NULL);
}

static void test_overflow_safety(void) {
    char tiny[16];
    json_buf_t jb;
    jb_init(&jb, tiny, sizeof(tiny));
    jb_puts(&jb, "0123456789abcdefghijklmnopqrstuvwxyz");
    assert(jb.overflow);
    assert(jb.len == 15);
    assert(tiny[15] == '\0');
}

static void test_command_and_fault_exact_matching(void) {
    const char *cmd = "{\"v\":1,\"cmd\":\"inject_fault\",\"id\":\"req-42\",\"scenario\":\"ipc_deadlock\",\"interval_ms\":250}";
    char val[64];
    int iv = 0;

    assert(jb_extract_str(cmd, "cmd", val, sizeof(val)));
    assert(strcmp(val, "inject_fault") == 0);

    assert(jb_extract_str(cmd, "scenario", val, sizeof(val)));
    assert(strcmp(val, "ipc_deadlock") == 0);
    assert(fault_from_name(val) == FAULT_IPC_DEADLOCK);
    assert(strcmp(fault_to_name(FAULT_IPC_DEADLOCK), "ipc_deadlock") == 0);

    /* Exact match with trailing CR/LF & whitespace */
    assert(fault_from_name("stall_reply\r\n") == FAULT_STALL_REPLY);
    assert(fault_from_name("  prio_inversion \n") == FAULT_PRIO_INVERSION);
    assert(fault_from_name("cpu_hog\n") == FAULT_CPU_HOG);
    assert(fault_from_name("none") == FAULT_NONE);

    /* Reject prefix/invalid garbage (must NOT match by first letter!) */
    assert(fault_from_name("stall_xyz") == FAULT_NONE);
    assert(fault_from_name("s") == FAULT_NONE);
    assert(fault_from_name("ipc") == FAULT_NONE);
    assert(fault_from_name("priority") == FAULT_NONE);
    assert(fault_from_name("cpu") == FAULT_NONE);
    assert(fault_from_name("") == FAULT_NONE);
    assert(fault_from_name(NULL) == FAULT_NONE);

    assert(jb_extract_int(cmd, "interval_ms", &iv));
    assert(iv == 250);
    assert(!jb_extract_str(cmd, "missing_key", val, sizeof(val)));
}

static void test_trace_burst_parser_real_percentiles(void) {
    /* Synthetic traceprinter output with 5 paired MSG_SENDV -> MSG_REPLYV durations:
       10us, 20us, 40us, 80us, 200us */
    const char *sample =
        "t:1000us CPU:0 THRUNNING pid:4102 tid:1\n"
        "t:1000us CPU:0 KER_CALL MSG_SENDV pid:4102 tid:1\n"
        "t:1005us CPU:1 KER_CALL MSG_RECEIVEV pid:4098 tid:1\n"
        "t:1010us CPU:1 KER_CALL MSG_REPLYV pid:4098 tid:1 cpid:4102 ctid:1\n"
        "t:2000us CPU:0 KER_CALL MSG_SENDV pid:4102 tid:1\n"
        "t:2020us CPU:1 KER_CALL MSG_REPLYV pid:4098 tid:1 cpid:4102 ctid:1\n"
        "t:3000us CPU:0 KER_CALL MSG_SENDV pid:4102 tid:1\n"
        "t:3040us CPU:1 KER_CALL MSG_REPLYV pid:4098 tid:1 cpid:4102 ctid:1\n"
        "t:4000us CPU:0 KER_CALL MSG_SENDV pid:4102 tid:1\n"
        "t:4080us CPU:1 KER_CALL MSG_REPLYV pid:4098 tid:1 cpid:4102 ctid:1\n"
        "t:5000us CPU:0 KER_CALL MSG_SENDV pid:4102 tid:1\n"
        "t:5200us CPU:1 KER_CALL MSG_REPLYV pid:4098 tid:1 cpid:4102 ctid:1\n"
        "t:5250us CPU:0 COMM SND_PULSE pid:4102 tid:1\n";

    trace_burst_stats_t st;
    trace_burst_parse_text(sample, &st);

    assert(st.total_events == 13);
    assert(st.context_switches == 1);
    assert(st.msg_sendv == 5);
    assert(st.msg_receivev == 1);
    assert(st.msg_replyv == 5);
    assert(st.pulses == 1);
    assert(st.paired_ipc_samples == 5);
    assert(fabs(st.p50_us - 40.0) < 0.01);
    assert(fabs(st.max_us - 200.0) < 0.01);
    assert(st.p95_us >= 80.0 && st.p95_us <= 200.0);

    /* Unpaired / empty trace MUST yield 0.0 (never hardcoded fake percentiles!) */
    trace_burst_stats_t empty_st;
    trace_burst_parse_text("t:100us CPU:0 KER_CALL MSG_SENDV pid:10 tid:1\n", &empty_st);
    assert(empty_st.msg_sendv == 1);
    assert(empty_st.paired_ipc_samples == 0);
    assert(empty_st.p50_us == 0.0 && empty_st.p95_us == 0.0 && empty_st.p99_us == 0.0 && empty_st.max_us == 0.0);

    /* Real verbatim QNX OS 8.0 traceprinter hex-cycle + rcvid pairing output */
    const char *qnx8_real =
        "  TRACE_CYCLES_PER_SEC:: 1000000000\n"
        "t:0x0000100000 CPU:00 THREAD          :THRUNNING          pid:4870176 tid:1\n"
        "t:0x0000100010 CPU:00 KER_CALL        :MSG_SENDV/11       coid:0x00000003\n"
        "t:0x0000100020 CPU:00 COMM            :SND_MESSAGE        rcvid:0x00000016 pid:81931\n"
        "t:0x000010c370 CPU:00 KER_CALL        :MSG_REPLYV/15      rcvid:0x00000016 status:0x00000000\n"
        "t:0x000010c400 CPU:00 KER_EXIT        :MSG_REPLYV/15      ret_val:0\n"
        "t:0x000010c500 CPU:00 COMM            :SND_PULSE_EXE      scoid:0x00010006 pid:81931\n";
    /* 0x10c370 - 0x100020 = 0xC350 = 50000 cycles @ 1e9 cps = 50.0us */
    trace_burst_stats_t qst;
    trace_burst_parse_text(qnx8_real, &qst);
    assert(qst.context_switches == 1);
    assert(qst.msg_sendv == 1);
    assert(qst.msg_replyv == 1);
    assert(qst.pulses == 1);
    assert(qst.paired_ipc_samples == 1);
    assert(fabs(qst.p50_us - 50.0) < 0.05);
    assert(fabs(qst.max_us - 50.0) < 0.05);
}

int main(void) {
    test_basic_serialization();
    test_overflow_safety();
    test_command_and_fault_exact_matching();
    test_trace_burst_parser_real_percentiles();
    printf("[PASS] target C unit tests (json_buf + fault_ipc exact match + trace_burst parser) passed!\n");
    return 0;
}
