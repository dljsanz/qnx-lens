#ifndef QNX_LENS_PROCFS_PROBE_H
#define QNX_LENS_PROCFS_PROBE_H

#include "json_buf.h"
#include <stdbool.h>

/* Check whether /proc/1/as is readable (detects QNX 8.0 --secure-procfs restrictions). */
bool procfs_probe_has_full_scope(void);

/* Enumerate /proc/<pid>/as via devctl() and emit JSON array contents into jb. */
void procfs_emit_processes_json(json_buf_t *jb);

#endif /* QNX_LENS_PROCFS_PROBE_H */
