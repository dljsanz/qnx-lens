#include "aps_probe.h"

#include <errno.h>
#include <string.h>

#if defined(__QNX__) && defined(__has_include) && __has_include(<sys/sched_aps.h>)
#include <sys/neutrino.h>
#include <sys/sched_aps.h>
#include <sys/syspage.h>

static bool g_aps_available = false;
static uint64_t g_window_cycles = 1;
static uint64_t g_cycles_per_sec = 0;

bool aps_probe_init(void) {
    sched_aps_info info;
    APS_INIT_DATA(&info);
    if (SchedCtl(SCHED_APS_QUERY_PARMS, &info, sizeof(info)) == EOK) {
        g_aps_available = true;
        g_window_cycles = info.windowsize_cycles > 0 ? (uint64_t)info.windowsize_cycles : 1;
        g_cycles_per_sec = (uint64_t)SYSPAGE_ENTRY(qtime)->cycles_per_sec;
        return true;
    }
    g_aps_available = false;
    return false;
}

static uint64_t cycles_to_ns(uint64_t cycles) {
    if (g_cycles_per_sec == 0) return 0;
    double sec = (double)cycles / (double)g_cycles_per_sec;
    return (uint64_t)(sec * 1000000000.0);
}

void aps_emit_partitions_json(json_buf_t *jb) {
    jb_putc(jb, '[');
    if (!g_aps_available) {
        jb_putc(jb, ']');
        return;
    }

    sched_aps_info info;
    APS_INIT_DATA(&info);
    if (SchedCtl(SCHED_APS_QUERY_PARMS, &info, sizeof(info)) != EOK) {
        jb_putc(jb, ']');
        return;
    }

    int n = info.num_partitions;
    if (n > 16) n = 16;

    sched_aps_partition_stats stats[16];
    memset(stats, 0, sizeof(stats));
    APS_INIT_DATA(&stats[0]);
    stats[0].id = 0;
    bool have_stats = (SchedCtl(SCHED_APS_PARTITION_STATS, stats, (size_t)n * sizeof(stats[0])) == EOK);

    int emitted = 0;
    for (int id = 0; id < n; ++id) {
        sched_aps_partition_info pinfo;
        APS_INIT_DATA(&pinfo);
        pinfo.id = (int16_t)id;
        if (SchedCtl(SCHED_APS_QUERY_PARTITION, &pinfo, sizeof(pinfo)) != EOK) {
            continue;
        }

        double usage_pct = 0.0;
        uint64_t crit_used_ns = 0;
        if (have_stats && g_window_cycles > 0) {
            usage_pct = ((double)stats[id].run_time_cycles / (double)g_window_cycles) * 100.0;
            if (usage_pct > 100.0) usage_pct = 100.0;
            crit_used_ns = cycles_to_ns((uint64_t)stats[id].critical_time_cycles);
        }

        if (emitted > 0) jb_putc(jb, ',');
        jb_putc(jb, '{');
        jb_kv_i64(jb, "id", pinfo.id, false);
        jb_kv_str(jb, "name", pinfo.name, true);
        jb_kv_i64(jb, "parent_id", pinfo.parent_id, true);
        jb_kv_dbl(jb, "budget_pct", (double)pinfo.budget_percent, true);
        jb_kv_dbl(jb, "usage_pct", usage_pct, true);
        jb_kv_u64(jb, "critical_used_ns", crit_used_ns, true);
        jb_kv_i64(jb, "bankruptcies", pinfo.pid_at_last_bankruptcy > 0 ? 1 : 0, true);
        jb_putc(jb, '}');
        emitted++;
    }
    jb_putc(jb, ']');
}

#else
bool aps_probe_init(void) { return false; }
void aps_emit_partitions_json(json_buf_t *jb) { jb_puts(jb, "[]"); }
#endif
