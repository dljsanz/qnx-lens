#ifndef QNX_LENS_RESMGR_CTRL_H
#define QNX_LENS_RESMGR_CTRL_H

#include "fault_ipc.h"
#include "json_buf.h"
#include <stdbool.h>

/* Initialize shared rig metrics SHM and start /dev/qnxlens Resource Manager thread. */
bool resmgr_ctrl_start(void);
void resmgr_ctrl_stop(void);

/* Programmatically set/read active fault scenario (used by both /dev/qnxlens write() and TCP commands). */
void resmgr_ctrl_set_fault(qnxlens_fault_t fault, int stall_delay_ms);
qnxlens_fault_t resmgr_ctrl_get_fault(void);

/* Emit rig_metrics JSON object into jb. */
void resmgr_ctrl_emit_metrics_json(json_buf_t *jb);

#endif /* QNX_LENS_RESMGR_CTRL_H */
