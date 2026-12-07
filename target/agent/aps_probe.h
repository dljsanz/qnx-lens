#ifndef QNX_LENS_APS_PROBE_H
#define QNX_LENS_APS_PROBE_H

#include "json_buf.h"
#include <stdbool.h>

/* Probe whether [module=aps] is active in the running QNX 8.0 microkernel IFS. */
bool aps_probe_init(void);

/* Emit JSON array of APS partition budgets & live sliding-window CPU usage. */
void aps_emit_partitions_json(json_buf_t *jb);

#endif /* QNX_LENS_APS_PROBE_H */
