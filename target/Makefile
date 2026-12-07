# QNX-Lens Target Makefile
# Note: On QNX OS 8.0, POSIX threads (pthread) are built directly into libc (no -lpthread).
#       Only network-facing binaries link -lsocket (io-sock).
#
# Targets:
#   make selfhosted         -> Native compilation inside QNX 8.0 QSTI Developer Desktop
#   make ARCH=aarch64le     -> Cross-compilation with QNX SDP 8.0 qcc (ARM64)
#   make ARCH=x86_64        -> Cross-compilation with QNX SDP 8.0 qcc (x86_64)
#   make host-test          -> Portable C11 unit tests on macOS / Linux host

ARCH ?= aarch64le
BUILD_DIR := build

QNX_CC := qcc -Vgcc_nto$(ARCH)
SELF_CC := gcc
HOST_CC := cc

QNX_CFLAGS := -std=gnu11 -D_QNX_SOURCE -O2 -Wall -Wextra -Icommon -Iagent
HOST_CFLAGS := -std=c11 -O2 -Wall -Wextra -Icommon -Iagent
QNX_NET_LIBS := -lsocket

AGENT_SRCS := \
	common/json_buf.c \
	agent/procfs_probe.c \
	agent/aps_probe.c \
	agent/resmgr_ctrl.c \
	agent/trace_burst.c \
	agent/tcp_server.c \
	agent/main.c

.PHONY: all selfhosted host-test clean

all: $(BUILD_DIR)
	$(QNX_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/qnx-lens-agent $(AGENT_SRCS) $(QNX_NET_LIBS)
	$(QNX_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/lidar_resmgr demo_rig/lidar_resmgr.c
	$(QNX_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/brake_ctrl demo_rig/brake_ctrl.c
	$(QNX_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/planner_node demo_rig/planner_node.c
	$(QNX_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/infotainment_hog demo_rig/infotainment_hog.c

selfhosted: $(BUILD_DIR)
	$(SELF_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/qnx-lens-agent $(AGENT_SRCS) $(QNX_NET_LIBS)
	$(SELF_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/lidar_resmgr demo_rig/lidar_resmgr.c
	$(SELF_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/brake_ctrl demo_rig/brake_ctrl.c
	$(SELF_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/planner_node demo_rig/planner_node.c
	$(SELF_CC) $(QNX_CFLAGS) -o $(BUILD_DIR)/infotainment_hog demo_rig/infotainment_hog.c

host-test:
	$(HOST_CC) $(HOST_CFLAGS) -o tests/test_json_buf tests/test_json_buf.c common/json_buf.c agent/trace_burst.c
	./tests/test_json_buf

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

clean:
	rm -rf $(BUILD_DIR) tests/test_json_buf
