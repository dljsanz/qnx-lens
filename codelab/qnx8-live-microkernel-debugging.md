id: qnx8-live-microkernel-debugging
title: Live QNX OS 8.0 Microkernel Debugging: IPC, Priority Inheritance, APS & AI MCP
summary: Boot QNX OS 8.0 on Apple Silicon macOS or Linux with QEMU 10+, build thread-safe Resource Managers, probe live IPC and priority inheritance via /proc devctl, catch deadlocks, and connect AI agents via MCP.
categories: Developer Tooling, Microkernel & RTOS
tags: intermediate
platforms: QEMU, macOS, Linux
published: 2026-12-07
featured: false
status: published
authors: QNX-Lens Team
feedback_link: https://github.com/qnx/codelabs/issues

# Live QNX OS 8.0 Microkernel Debugging: IPC, Priority Inheritance, APS & AI MCP

## Overview & Why Microkernel Observability Differs from Linux
Duration: 3:00

In a monolithic Linux kernel, device drivers, filesystems, and network stacks run inside kernel space. When a driver stalls or deadlocks, you reach for `dmesg`, `ftrace`, or `eBPF`.

**QNX OS 8.0 is a true real-time microkernel** (`procnto-smp-instr`). Almost everything that matters in an automotive or robotics stack—LiDAR drivers (`/dev/lidar`), trajectory planners (`/dev/planner`), networking (`io-sock`), and filesystems—runs as isolated **user-space Resource Managers** communicating via synchronous, kernel-mediated **Message Passing** (`MsgSend` / `MsgReceive` / `MsgReply`).

Because of that architecture, the failure modes you debug on QNX 8.0 look fundamentally different from Linux:

- **Synchronous IPC Blocking Chains**: A safety-critical thread (`brake_ctrl`, `SCHED_FIFO` priority `50`) calling `read("/dev/lidar")` enters kernel state `STATE_SEND` or `STATE_REPLY` pointing directly at the server's `(pid, chid, coid, scoid)`.
- **Microkernel Priority Inheritance (PI)**: While `lidar_resmgr` (base priority `15`) services `brake_ctrl`'s message, the QNX microkernel automatically boosts `lidar_resmgr`'s effective priority to `50` (`priority != real_priority`) so lower-priority infotainment workloads cannot preempt it.
- **Unmitigated Priority Inversion**: If that server acquires an internal `pthread_mutex_t` that omitted `PTHREAD_PRIO_INHERIT`, priority inheritance breaks and a priority `25` background hog can starve a priority `50` braking loop.
- **Cross-Process IPC Deadlocks**: If server A synchronously `MsgSend`s to server B while server B synchronously `MsgSend`s back to server A, neither thread crashes—both sit silently in `STATE_REPLY` forever.
- **Adaptive Partitioning Scheduler (APS)**: Hard CPU budget guarantees per subsystem (`SafetyBrake`, `SensorPipeline`, `Infotainment`) enforced by the microkernel when `[module=aps]` is loaded.

### What You Will Build

In this hands-on codelab, you will deploy and inspect **QNX-Lens**, a zero-Eclipse real-time observability workbench and Model Context Protocol (MCP) server for QNX OS 8.0:

![QNX-Lens End-to-End Architecture](assets/architecture.svg)

By the end of this tutorial (~40 minutes), you will be able to:

1. Boot the official **QNX SDP 8.0 Quick Start Target Image (QSTI)** on Apple Silicon macOS (or Linux) with QEMU 10+/11+ and clean port forwarding.
2. Navigate QNX 8.0's three major architectural changes vs QNX 7.1 (`--secure-procfs`, `io-sock`, and fine-grained kernel locking).
3. Write and compile thread-safe QNX 8.0 Resource Managers (`/dev/lidar` and `/dev/qnxlens`) directly on the target or via `qcc`.
4. Probe live process channels, thread states, IPC edges, and priority inheritance directly from `/proc/{pid}/as` using `sys/procfs.h` `devctl()` calls—and deep-dive inspect any of QNX 8.0's 28+ OS processes including `procnto-smp-instr`.
5. Inject real mixed-criticality faults, capture 1-second `tracelogger` bursts, scrub the Time-Travel timeline, export directly to **Perfetto** (`ui.perfetto.dev`), generate `git apply`-verified C unified diffs & Markdown incident reports, and run CI health gates with the `qnx-lens` CLI.
6. Connect Claude, Gemini CLI, or Cursor to your running QNX 8.0 target through **9 live runtime MCP tools** (including `qnx_export_incident_report`).
7. Optionally enable APS (`[module=aps]`) via `mkqnximage` and cross-compile for Raspberry Pi 5.

### Prerequisites

- **Host OS**: macOS (Apple Silicon M1/M2/M3/M4 or Intel) or Ubuntu/Debian Linux.
- **Node.js 20+** and **npm 10+** (for the host bridge, React cockpit, and MCP server).
- **QEMU 10+** (installed in Step 2 via Homebrew or `apt`).
- **QNX Everywhere Non-Commercial License** (free at [qnx.com/getqnx](https://www.qnx.com/getqnx)) and **QNX Software Center (QSC)** to download the QNX 8.0 QSTI for QEMU.

<aside class="positive">
<strong>No QNX image downloaded yet?</strong> You can still explore the entire QNX-Lens v2.0 Web Console, Process Deep-Dive Drawer, Perfetto export, <code>qnx-lens</code> CLI, deterministic AI Copilot with C diffs, and all 9 MCP tools in 10 seconds using the 3 bundled <strong>real live QNX OS 8.0.0 QEMU recordings</strong> (<code>cd host &amp;&amp; npm install &amp;&amp; npm run demo:replay</code>) or the interactive simulator (<code>npm run dev:mock</code>), then switch to live QEMU whenever your QSTI finishes downloading.
</aside>

### Verify Checkpoint

Before moving to Step 2, confirm you have Node.js 20+ installed on your host machine:

```bash
node -v && npm -v
# Expected: v20.x.x (or newer) and 10.x.x
```

---

## Boot QNX 8.0 QSTI on Apple Silicon macOS (or Linux) with QEMU 10+
Duration: 8:00

Official QNX documentation covers QSTI on Ubuntu and WSL, leaving Apple Silicon macOS developers piecing together QEMU flags and port forwards by hand. This step gives you a repeatable, zero-Docker workflow on both macOS and Linux.

### 1. Install QEMU 10+

On **macOS (Apple Silicon / Intel)** using Homebrew:

```bash
brew install qemu
qemu-system-aarch64 --version
```

On **Ubuntu / Debian Linux**:

```bash
sudo apt-get update && sudo apt-get install -y qemu-system-arm qemu-system-x86
qemu-system-aarch64 --version
```

Confirm your version is **QEMU 10.0 or newer** (QNX 8.0's VirtIO and GIC implementations rely on modern QEMU device models; Homebrew ships QEMU 10+/11+).

### 2. Download & Compact the QNX 8.0 Quick Start Target Image (QSTI)

1. Register for a free non-commercial QNX Everywhere license at [https://www.qnx.com/getqnx](https://www.qnx.com/getqnx).
2. Open **QNX Software Center (QSC)**, sign in, and install **QNX SDP 8.0 Quick Start Target Image for QEMU** (`x86_64` or `aarch64le`), which extracts a raw disk image and `output/ifs.bin` kernel image.
3. **(Recommended on macOS laptops — saves ~40 GB of SSD space)** Convert the sparse raw QSTI disk image into compressed `qcow2` before booting:

```bash
qemu-img convert -f raw -O qcow2 ~/qnx-images/disk-qemu.img ~/qnx-images/qnx8-qsti.qcow2
ls -lh ~/qnx-images/qnx8-qsti.qcow2
```

### 3. Launch QEMU with QNX-Lens Port Forwarding (Fixing macOS Networking)

On macOS, QNX's stock Linux `runimage` script prints `Networking not supported` because macOS lacks Linux TAP bridges out of the box. Our `infra/run_qemu.sh` solves this cleanly using QEMU user-mode networking (`-netdev user,hostfwd=...`) with zero privileged host setup:

```bash
git clone https://github.com/dljsanz/qnx-lens.git
cd qnx-lens

# For x86_64 QSTI (verified live on Apple Silicon macOS with QEMU 11.1.4):
./infra/run_qemu.sh --arch x86_64 \
  --image ~/qnx-images/qnx8-qsti.qcow2 \
  --kernel ~/qnx-images/output/ifs.bin

# Or for ARM64 (aarch64le) QSTI:
./infra/run_qemu.sh --arch aarch64 --image ~/qnx-images/qnx8-qsti-aarch64.qcow2
```

Under the hood, `infra/run_qemu.sh` executes this verified `qemu-system-x86_64` command (note `if=ide` + `-kernel output/ifs.bin` + `virtio-net-pci` + `virtio-rng-pci`):

```bash
qemu-system-x86_64 \
  -cpu max \
  -smp 4 \
  -m 4G \
  -drive file=~/qnx-images/qnx8-qsti.qcow2,format=qcow2,if=ide,id=drv0 \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:9876-:9876,hostfwd=tcp:127.0.0.1:8000-:8000 \
  -device virtio-net-pci,netdev=net0,mac=52:54:00:cf:bf:ed \
  -object rng-random,filename=/dev/urandom,id=rng0 \
  -device virtio-rng-pci,rng=rng0 \
  -kernel ~/qnx-images/output/ifs.bin \
  -nographic
```

| Host Port | Guest Port | Purpose |
|---|---|---|
| `127.0.0.1:2222` | `:22` | SSH / `scp` / `infra/deploy_to_qnx.sh` source sync |
| `127.0.0.1:9876` | `:9876` | QNX-Lens bidirectional TCP NDJSON telemetry & fault control |
| `127.0.0.1:8000` | `:8000` | Optional `qconn` target agent |

### 4. Verify SSH Access & Default QSTI Credentials

Wait ~15–25 seconds for `io-sock` and `sshd` to initialize, then connect from a second host terminal:

```bash
ssh -p 2222 -o StrictHostKeyChecking=no qnxuser@127.0.0.1
```

- Default SSH login: user `qnxuser` / password `qnxuser`.
- **Root escalation note**: QNX 8.0 QSTI disables direct `root` password SSH login by default—always SSH in as `qnxuser`, then escalate with `sudo` (password `qnxuser`) or `su root` on the serial console!

Verify the kernel and self-hosted compiler inside QNX 8.0:

```sh
uname -a
# Verified output: QNX qnxqemu 8.0.0 2024/08/21-15:09:45EDT x86pc x86_64
gcc --version
pidin info
```

### QEMU 10+/11+ / IDE / GIC / VirtIO Troubleshooting Table

| Symptom | Root Cause | Exact Fix |
|---|---|---|
| Official QNX `runimage` prints `Networking not supported` on macOS | Stock script expects Linux `tap0` / `bridge` networking | Launch with `./infra/run_qemu.sh` using `-netdev user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:9876-:9876` |
| Root disk fails to mount on `x86_64` QSTI (`if=virtio` hangs) | QNX 8.0 `x86_64` QSTI IFS probes the IDE controller (`devb-eide`) for the root partition | Pass `-drive file=...,format=qcow2,if=ide,id=drv0` together with `-kernel output/ifs.bin` |
| Extracted QSTI disk consumes ~40 GB of macOS disk space | Uncompressed raw disk image allocates sparse extents on APFS | Run `qemu-img convert -f raw -O qcow2 disk-qemu.img qnx8-qsti.qcow2` |
| `ssh root@127.0.0.1` rejects password immediately | QSTI `sshd_config` disables direct `PermitRootLogin` over password auth | SSH in as `qnxuser` (password `qnxuser`) and run privileged commands via `sudo` |
| Kernel hangs right after boot on `aarch64` | Newer QEMU defaults `-M virt` to GICv3 for older startup binaries | Pin `-M virt-7.2` (or `-M virt,gic-version=2`) and `-cpu cortex-a57` with `virtio-blk-device` and `virtio-net-device` |
| `Address already in use` on port `2222` or `9876` | Stale QEMU process holding the forwarded port | Run `lsof -i :9876 -i :2222` and terminate the stale QEMU instance before relaunching |

<aside class="negative">
<strong>Important Exit Tip:</strong> In <code>-nographic</code> serial mode, pressing <code>Ctrl+C</code> forwards SIGINT to the QNX shell—it does <strong>not</strong> kill QEMU. To exit QEMU cleanly, press <code>Ctrl+A</code> followed by <code>X</code>.
</aside>

### Verify Checkpoint

Confirm your SSH session reaches the live QNX 8.0 microkernel over `127.0.0.1:2222`:

```bash
ssh -p 2222 qnxuser@127.0.0.1 "uname -s -n -r -m"
# Expected: QNX qnxqemu 8.0.0 x86_64  (or aarch64le)
```

---

## QNX 8.0 Under the Hood: Secure Procfs, io-sock, and Fine-Grained Locking
Duration: 4:00

Developers porting tools or tutorials written for QNX 7.1 immediately hit three breaking changes in **QNX OS 8.0**. Understanding them before writing code saves hours of debugging.

### 1. Hardened `/proc` (`--secure-procfs` by Default)

QNX 8.0 boots `procnto-smp-instr` with `--secure-procfs` enabled by default. Non-root users (`qnxuser`) can no longer open `/proc/{pid}/as` for processes owned by other UIDs—`open()` fails immediately with `EPERM`.

You can observe this directly in `target/agent/procfs_probe.c` (`lines 74–81`):

```c
bool procfs_probe_has_full_scope(void) {
    int fd = open("/proc/1/as", O_RDONLY);
    if (fd >= 0) {
        close(fd);
        return true;
    }
    return false;
}
```

When `qnx-lens-agent` starts as `qnxuser`, it detects `procfs_scope: "self_only"` and prints a clear diagnostic instead of crashing silently. For system-wide IPC topology across all processes, run the agent as `root` (or grant `PROCMGR_AID_DEBUG` and `PROCMGR_AID_TRACE` via a QNX security policy `secpol`).

### 2. Legacy `io-pkt` Retired → Native `io-sock`

QNX 8.0 permanently removed the legacy `io-pkt` networking stack in favor of FreeBSD-derived `io-sock`.

- **Do NOT** copy old QNX 7.1 `Makefile` workarounds (`path_to_io-sock` or custom `libsocket` search paths).
- Simply link standard `-lsocket` for network-facing binaries (note also that QNX 8.0 integrates POSIX threads directly into `libc`—no `-lpthread` flag needed; see `target/Makefile` lines `18` and `20`):

```makefile
QNX_CFLAGS := -std=gnu11 -D_QNX_SOURCE -O2 -Wall -Wextra -Icommon -Iagent
QNX_NET_LIBS := -lsocket
```

Our TCP NDJSON telemetry server (`target/agent/tcp_server.c`) uses pure POSIX sockets (`socket`, `setsockopt(TCP_NODELAY)`, `select`, `O_NONBLOCK`) directly over `io-sock`—zero external C libraries required.

### 3. Fine-Grained Kernel Locking & Multithreaded Resource Managers

QNX 8.0 replaces the single big kernel lock from earlier releases with **fine-grained kernel locking** to scale deterministically across high-core-count SMP SoCs.

What this means for your user-space Resource Managers:

- Never rely on accidental kernel serialization between threads handling concurrent client requests.
- Always protect shared device state with explicit `pthread_mutex_t` locks configured with `PTHREAD_PRIO_INHERIT` so kernel-level message-passing priority inheritance seamlessly extends into your internal critical sections:

```c
pthread_mutexattr_t mattr;
pthread_mutexattr_init(&mattr);
#ifdef PTHREAD_PRIO_INHERIT
pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);
#endif
pthread_mutex_init(&g_ctrl_lock, &mattr);
pthread_mutexattr_destroy(&mattr);
```

<aside class="positive">
<strong>Check your QNX 8.0 environment:</strong> Run <code>pidin | grep io-sock</code> inside QNX to verify <code>io-sock</code> is serving the network stack, and test <code>ls -l /proc/1/as</code> as <code>qnxuser</code> vs <code>root</code> to see <code>--secure-procfs</code> permissions in action.
</aside>

### Verify Checkpoint

Confirm all three QNX 8.0 runtime traits inside your target shell:

```sh
pidin | grep -E "procnto-smp-instr|io-sock"
# Expected: procnto-smp-instr and io-sock both listed as active processes
```

---

## Build a Thread-Safe QNX 8.0 Resource Manager (/dev/lidar and /dev/qnxlens)
Duration: 7:00

In QNX OS 8.0, a **Resource Manager** is an ordinary user-space process that attaches a path (like `/dev/lidar` or `/dev/qnxlens`) into the pathname space. When any client calls `open()`, `read()`, `write()`, or `devctl()` on that path, the POSIX C library transparently converts it into a synchronous QNX `MsgSend()` to your Resource Manager's channel.

QNX-Lens uses **three** native Resource Managers:
1. `/dev/qnxlens` (`target/agent/resmgr_ctrl.c`) — control & live telemetry device exposed by `qnx-lens-agent`.
2. `/dev/lidar` (`target/demo_rig/lidar_resmgr.c`) — simulated LiDAR driver running at base priority `15`.
3. `/dev/planner` (`target/demo_rig/planner_node.c`) — trajectory planner at priority `30` (used to reproduce cross-process deadlocks).

### Anatomy of `/dev/qnxlens` (`target/agent/resmgr_ctrl.c`)

Every QNX Resource Manager follows the same clean 5-step pattern:

```c
static void *resmgr_thread_fn(void *arg) {
    (void)arg;
    dispatch_t *dpp = dispatch_create();
    if (!dpp) {
        perror("dispatch_create(/dev/qnxlens)");
        return NULL;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t attr;

    /* 1. Populate default POSIX connect & I/O handlers */
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    /* 2. Override read & write with our custom handlers */
    ifuncs.read = io_read_handler;
    ifuncs.write = io_write_handler;
    /* 3. Initialize character device permissions */
    iofunc_attr_init(&attr, S_IFCHR | 0666, NULL, NULL);

    /* 4. Mount /dev/qnxlens into QNX pathname space */
    if (resmgr_attach(dpp, &rattr, QNXLENS_DEV_PATH, _FTYPE_ANY, 0,
                      &cfuncs, &ifuncs, &attr) == -1) {
        perror("resmgr_attach(/dev/qnxlens)");
        return NULL;
    }

    /* 5. Enter synchronous MsgReceive -> dispatch -> MsgReply loop */
    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (g_running && ctp) {
        if ((ctp = dispatch_block(ctp)) == NULL) break;
        dispatch_handler(ctp);
    }
    return NULL;
}
```

### Handling Synchronous `MsgReply` in `/dev/lidar` (`target/demo_rig/lidar_resmgr.c`)

Notice how `lidar_io_read` validates the request with `iofunc_read_verify`, simulates configurable microkernel faults, and completes the client's `read()` with `MsgReply(ctp->rcvid, ...)` returning `_RESMGR_NOREPLY`:

```c
static int lidar_io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    int st = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;

    int fault = g_shm ? g_shm->active_fault : FAULT_NONE;

    if (fault == FAULT_STALL_REPLY) {
        int delay_ms = (g_shm && g_shm->stall_delay_ms > 0) ? g_shm->stall_delay_ms : 120;
        usleep((useconds_t)delay_ms * 1000U);
    } else if (fault == FAULT_IPC_DEADLOCK) {
        /* Synchronous call into /dev/planner while planner_node waits on /dev/lidar */
        int pfd = open(PLANNER_DEV_PATH, O_RDONLY);
        if (pfd >= 0) {
            char tmp[32];
            (void)read(pfd, tmp, sizeof(tmp));
            close(pfd);
        }
    } else if (fault == FAULT_PRIO_INVERSION) {
        /* Blocks on non-PI mutex held by prio-10 bg_calibration_worker */
        pthread_mutex_lock(&g_no_pi_lock);
        pthread_mutex_unlock(&g_no_pi_lock);
    }

    char frame[96];
    uint64_t seq = g_shm ? ++g_shm->lidar_frames_total : 1;
    int len = snprintf(frame, sizeof(frame), "LIDAR_FRAME seq=%llu obstacle_m=14.82\n",
                       (unsigned long long)seq);
    size_t nbytes = ((size_t)len < msg->i.nbytes) ? (size_t)len : msg->i.nbytes;
    MsgReply(ctp->rcvid, (int)nbytes, frame, nbytes);
    return _RESMGR_NOREPLY;
}
```

### Subtle QNX Neutrino Detail: Why `PTHREAD_PRIO_NONE` Matters for Priority Inversion Labs

Unlike Linux glibc (where `PTHREAD_MUTEX_INITIALIZER` defaults to no priority inheritance), **QNX Neutrino enables** `PTHREAD_PRIO_INHERIT` **by default** on standard initialized mutexes! That means a naive `PTHREAD_MUTEX_INITIALIZER` on QNX 8.0 will silently inherit priority and *prevent* the priority inversion you are trying to test.

To reproduce genuine unmitigated Priority Inversion on QNX 8.0 (and verify your observability tooling catches it), `target/demo_rig/lidar_resmgr.c` (`lines 43–57`) explicitly opts out with `PTHREAD_PRIO_NONE`:

```c
pthread_mutexattr_t mattr;
pthread_mutexattr_init(&mattr);
pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_NONE);
pthread_mutex_init(&g_no_pi_lock, &mattr);
pthread_mutexattr_destroy(&mattr);
```

In production code, always keep `PTHREAD_PRIO_INHERIT` (as `target/agent/resmgr_ctrl.c`, lines `179–180`, explicitly enforces on `g_ctrl_lock`) so kernel message-passing priority inheritance carries cleanly across internal critical sections.

### Deploy & Compile Natively Inside QNX 8.0 QSTI

From your host terminal, run `infra/deploy_to_qnx.sh` to upload `target/` over SSH and compile all 5 binaries natively using QSTI's self-hosted GCC (`make selfhosted`):

```bash
./infra/deploy_to_qnx.sh --start
```

(If your QSTI requires `sudo` instead of `su root`, SSH in as `qnxuser` and run `sudo ./demo_rig/run_demo_rig.sh start && sudo ./build/qnx-lens-agent --port 9876 --interval 200` inside `~/qnx-lens-target`.)

In a second SSH session into QNX 8.0, interact directly with your new Resource Managers using standard UNIX shell tools:

```sh
# Read live JSON telemetry straight from /dev/qnxlens (measured on QNX 8.0 QEMU):
cat /dev/qnxlens
# {"active_fault":"none","brake_loop_hz":50,"brake_last_latency_us":173,"brake_p50_us":164,"brake_p99_us":301,"deadline_misses":0,"lidar_frames_total":1240,"resmgr_device":"/dev/qnxlens"}

# Read a live frame from /dev/lidar:
head -n 1 /dev/lidar
# LIDAR_FRAME seq=1241 obstacle_m=14.82

# Trigger a 120ms stall directly via /dev/qnxlens:
echo "fault:stall_reply" > /dev/qnxlens
cat /dev/qnxlens

# Clear the fault back to normal:
echo "fault:none" > /dev/qnxlens
```

<aside class="positive">
<strong>Zero Third-Party Dependencies:</strong> Every target binary (<code>qnx-lens-agent</code>, <code>lidar_resmgr</code>, <code>brake_ctrl</code>, <code>planner_node</code>, <code>infotainment_hog</code>) compiles with 0 warnings under <code>-std=gnu11 -D_QNX_SOURCE -O2 -Wall -Wextra</code> on both <code>x86_64</code> and <code>aarch64le</code> using only <code>libc</code> (which includes <code>pthread</code> on QNX 8.0) and <code>libsocket</code>.
</aside>

### Verify Checkpoint

Confirm all three Resource Managers are mounted in the QNX pathname space and `/dev/qnxlens` returns valid JSON:

```sh
ls -l /dev/qnxlens /dev/lidar /dev/planner && cat /dev/qnxlens
# Expected: three character devices listed + one-line JSON with "active_fault":"none"
```

---

## Probe Live IPC and Priority Inheritance via /proc devctl (DCMD_PROC_TIDSTATUS)
Duration: 6:00

Parsing `pidin` stdout strings in a shell loop is slow, fragile across QNX versions, and misses structured blocking targets. Instead, `qnx-lens-agent` queries the QNX 8.0 microkernel directly through `sys/procfs.h` `devctl()` calls on `/proc/{pid}/as`.

![Priority Inheritance vs Priority Inversion and IPC Deadlock](assets/ipc-priority-inheritance.svg)

### 1. Enumerating Processes & Executable Names

For every numeric PID directory in `/proc`, `target/agent/procfs_probe.c` opens `/proc/{pid}/as` read-only and calls two fast `devctl()` operations:

```c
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
if (devctl(fd, DCMD_PROC_MAPDEBUG_BASE, &dname, sizeof(dname), NULL) == EOK &&
    dname.info.path[0] != '\0') {
    const char *slash = strrchr(dname.info.path, '/');
    base_name = slash ? slash + 1 : dname.info.path;
}
```

### 2. Two-Call Channel Discovery (`DCMD_PROC_CHANNELS`)

Every QNX server exposes message channels (`chid`). `DCMD_PROC_CHANNELS` uses a two-call pattern: pass `NULL` first to get the exact channel count, then fetch the `procfs_channel` array including live `send_queue_depth`, `receive_queue_depth`, and `reply_queue_depth` (`target/agent/procfs_probe.c`, lines `86–91`):

```c
int count = 0;
if (devctl(fd, DCMD_PROC_CHANNELS, NULL, 0, &count) == EOK && count > 0) {
    if (count > 64) count = 64;
    procfs_channel chs[64];
    memset(chs, 0, sizeof(chs));
    int got = 0;
    if (devctl(fd, DCMD_PROC_CHANNELS, chs, (size_t)count * sizeof(procfs_channel), &got) == EOK) {
        /* Emit chid, flags, send_queue_depth, receive_queue_depth, reply_queue_depth */
    }
}
```

### 3. Sparse Thread Walk & Exact IPC Blocking Edges (`DCMD_PROC_TIDSTATUS`)

QNX thread IDs (`tid`) can become sparse as threads exit and respawn. `DCMD_PROC_TIDSTATUS` solves this cleanly: pass `st.tid = 1`, and the kernel fills `st` with the requested TID **or the next existing TID**, so incrementing `st.tid++` visits every live thread in O(T) calls without guessing upper bounds (`target/agent/procfs_probe.c`, lines `115–133`):

```c
procfs_status st;
memset(&st, 0, sizeof(st));
st.tid = 1;

while (emitted < 64 && devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof(st), NULL) == EOK) {
    /* Priority Inheritance ground truth:
     *   st.real_priority = thread's configured base priority (e.g. 15)
     *   st.priority      = thread's current effective priority (e.g. 50 when boosted!) */

    if (st.state == STATE_SEND || st.state == STATE_REPLY) {
        /* Exact directed edge in the Wait-For Graph:
         * (this_pid : st.tid) --[SEND|REPLY]--> (st.blocked.connect.pid : chid) */
        emit_connect_edge(st.blocked.connect.pid,
                          st.blocked.connect.chid,
                          st.blocked.connect.coid,
                          st.blocked.connect.scoid);
    } else if (st.state == STATE_RECEIVE) {
        /* Server thread idle on its own channel */
        emit_channel_wait(st.blocked.channel.chid);
    } else if (st.state == STATE_MUTEX || st.state == STATE_CONDVAR || st.state == STATE_SEM) {
        /* Blocked on synchronization object */
        emit_sync_wait(st.blocked.sync.id);
    }

    st.tid++;
}
```

### How QNX-Lens Turns Raw `procfs_status` Into Real-Time Diagnostics

Every `200 ms`, `qnx-lens-agent` streams one NDJSON snapshot over TCP `:9876` to `@qnx-lens/bridge`, which runs three real-time analyzers:

1. **Priority Inheritance Detector**: Whenever `thread.priority > thread.real_priority`, QNX-Lens highlights a cyan `15 → 50 ↑ PI` badge on the server node (`lidar_resmgr`).
2. **Tarjan SCC Deadlock Detector**: From all `STATE_SEND` and `STATE_REPLY` edges (`client_pid → blocked.connect.pid`), the bridge constructs the Wait-For Graph and runs Tarjan's strongly connected components algorithm. Any cycle of length >= 2 triggers a `CRITICAL` `IPC_DEADLOCK` alert in under 1 millisecond.
3. **Unmitigated Priority Inversion Detector**: If a high-priority thread (`brake_ctrl`, prio `50`) is blocked on a server whose thread is stuck in `STATE_MUTEX` while a lower-priority holder sits starved in `STATE_READY` (`priority == real_priority`) behind a medium-priority CPU hog (`infotainment_hog`, prio `25`), QNX-Lens raises `PRIORITY_INVERSION` with the exact offending mutex `sync_id`.

### Live QNX 8.0 Normal Baseline & Any-Process Deep-Dive (`procnto-smp-instr`)

When connected to a live QNX 8.0 target (`28` OS processes / `154` threads), QNX-Lens v2.0 defaults to **Focus Workload** mode with interactive zoom (`0.5×–3×`), pan, process search, and hover IPC chain highlighting—while letting you toggle to **All OS (28)** or click **any** process node to open the **Process Deep-Dive Inspector** (`GET /api/process/{pid}`):

![Live QNX 8.0 v2 Normal Baseline Cockpit](assets/live_qnx8_v2_01_normal.png)

Click `procnto-smp-instr` (PID `1`) to inspect all `30` live microkernel threads returned by `DCMD_PROC_TIDSTATUS` (`INTR`, `RUNNING`, `RECEIVE`, `ch:1 · MsgReceivev`, CPU time, and parent/child navigation)—proving QNX-Lens works as a general-purpose daily driver across every process on the target, not just our demo rig:

![Live QNX 8.0 Process Deep-Dive Inspector on procnto-smp-instr](assets/live_qnx8_v2_02_drawer_procnto.png)

### Verify Checkpoint

Verify the raw TCP NDJSON stream directly from the host on forwarded port `9876`:

```bash
nc 127.0.0.1 9876 | head -n 1
# Expected: single-line JSON with "type":"snapshot", "procfs_scope":"full", and "processes":[...]
```

---

## Run the Chaos Lab: Deadlocks, tracelogger, Perfetto, C Diffs and qnx-lens CLI
Duration: 5:00

Now let's connect the QNX-Lens v2.0 host cockpit to your live QNX 8.0 QEMU target (using the graphical **Connection Switcher** with live TCP probing via `POST /api/target/probe`, or CLI/replay mode), reproduce all four microkernel faults, inspect `git apply`-verified C unified diffs, export to Perfetto, and run the CI CLI.

### 1. Start the Host Bridge & Web Cockpit

From the `host/` directory on your workstation:

```bash
cd host
npm install
npm run build

# Mode A — Live QNX 8.0 QEMU (connects to 127.0.0.1:9876):
npm run dev:live

# Mode B — Zero-hardware 10-second Replay (uses recorded QNX 8.0 sessions):
# npm run demo:replay

# Mode C — Live Wire-Identical Simulator (interactive chaos without QEMU):
# npm run dev:mock
```

Open your browser to `http://127.0.0.1:4173` (or run `npm run dev:web` in a second terminal for Vite hot-reload on `http://127.0.0.1:5173`).

### 2. Verify Healthy Baseline & Live Priority Inheritance

In the **Live IPC Topology** canvas and **Brake Control Loop** chart, confirm:
- `brake_ctrl` (prio `50`, `SCHED_FIFO`) is executing its 50 Hz loop with latency **< 1,000 μs** (`0` deadline misses).
- `lidar_resmgr` displays the glowing cyan `15 → 50 ↑ PI` badge whenever servicing `brake_ctrl`'s synchronous `MsgSend`.

### 3. Inject & Diagnose All 4 Microkernel Faults

Use the **Chaos & Fault Injection Lab** panel (each button sends an NDJSON `inject_fault` command over TCP `:9876` → `/dev/qnxlens`):

1. **ResMgr Stall** (`stall_reply`):
   - `lidar_resmgr` sleeps `120 ms` before calling `MsgReply()`.
   - `brake_ctrl` stays pinned in `STATE_REPLY`, its latency chart spikes past the red `20,000 μs` hard-deadline line, and deadline misses increment.
2. **IPC Deadlock** (`ipc_deadlock`):
   - Inside `lidar_resmgr.c`, `lidar_io_read()` synchronously reads `/dev/planner`. Inside `planner_node.c`, `planner_io_read()` synchronously reads `/dev/lidar`.
   - Within 1 snapshot (`200 ms`), the IPC Topology pulses crimson red on the cycle `lidar_resmgr ⇄ planner_node`, the **Time-Travel Scrubber** marks the anomaly red on its timeline strip, and clicking **Diagnose** generates syntax-highlighted, `git apply --check`-verified C Unified Diffs (`target/demo_rig/planner_node.c`, `+6 -23`, `MsgReply`/`TimerTimeout`) alongside a 1-click **Incident Report** (`Copy Markdown` / `Download .md`):

   ![Live QNX 8.0 IPC Deadlock with Unified C Diff and Incident Report](assets/live_qnx8_v2_03_deadlock_diff.png)

   - **Real-Hardware QNX Kernel Gotcha — Why We Pre-Open FDs Before** `TimerTimeout()`: In a live chaos lab, an unbounded `MsgSend` deadlock would freeze both processes until killed with `slay -9`. You might expect `TimerTimeout()` before `open()` + `read()` to bound the deadlock—**but on real QNX 8.0**, `TimerTimeout()` **is one-shot per kernel call!** Calling `open("/dev/planner", O_RDONLY)` consumes the one-shot timeout during `procnto` pathname resolution before `_IO_CONNECT` ever reaches `/dev/planner`, leaving the subsequent `read()` blocked forever.
   - **Verified Fix** (`target/demo_rig/lidar_resmgr.c`, lines `99–128`, and `target/demo_rig/planner_node.c`, lines `37–84`): Pre-open `g_planner_fd` during normal operation so `TimerTimeout(1200ms)` arms the single `_IO_READ` `MsgSend` directly:

   ```c
   /* Pre-opened FD ensures one-shot TimerTimeout arms _IO_READ MsgSend directly */
   while (!g_stop && g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {
       uint64_t timeout_ns = 1200000000ULL; /* 1200ms kernel IPC watchdog */
       TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                    NULL, &timeout_ns, NULL);
       char tmp[32];
       ssize_t r = read(g_planner_fd, tmp, sizeof(tmp));
       if (r >= 0) break;
       if (errno != ETIMEDOUT) { close(g_planner_fd); g_planner_fd = -1; break; }
   }
   ```

3. **Priority Inversion** (`prio_inversion`):
   - `bg_calibration_worker` (prio `10`) acquires `g_no_pi_lock` (explicitly configured with `PTHREAD_PRIO_NONE`), `lidar_resmgr` blocks on `STATE_MUTEX`, and `infotainment_hog` elevates to prio `25` and saturates CPU. On real QNX 8.0 QEMU, `brake_p99` spikes to `41.3 ms` and `tracelogger` paired IPC peaks at `14,073.63 μs`.
   - Open the **QNX Runtime AI Copilot** drawer and click **Diagnose Current State**—even with zero external API keys, the deterministic microkernel engine pinpoints the non-PI mutex and outputs a `git apply`-verified `PTHREAD_PRIO_INHERIT` unified diff!
4. **Capture 1s tracelogger Burst**:
   - Triggers `target/agent/trace_burst.c` (`lines 42–188, 259–295`) on QNX 8.0 (note: copy `$QNX_TARGET/x86_64/usr/bin/traceprinter` to `/tmp/traceprinter` on stock QSTI if not pre-installed):
     ```sh
     tracelogger -n 1 -s 1 -f /tmp/qnxlens_burst.kev
     /tmp/traceprinter -f /tmp/qnxlens_burst.kev
     ```
   - Real QNX 8.0 `traceprinter` lines use hex cycle timestamps calibrated by the header's `TRACE_CYCLES_PER_SEC::` line, and pair `SND_MESSAGE` with `MSG_REPLYV` by `rcvid`:
     ```text
       TRACE_CYCLES_PER_SEC:: 999600000
       t:0x2e71559de0 CPU:00 COMM   :SND_MESSAGE  rcvid:0x00000019 ...
       t:0x2e7156e410 CPU:00 KER_CALL:MSG_REPLYV  rcvid:0x00000019 ...
     ```
   - On live QNX 8.0 QEMU, normal paired IPC measures `p50 = 84.03 μs` / `max = 87.03 μs`; switch to the **Trace Burst** tab in the Thread Matrix to inspect the live breakdown.
5. **Clear Fault & Verify Recovery**:
   - Captures the `before` baseline, resets `/dev/qnxlens` to `fault:none`, polls `/api/state`, and renders a quantitative **Before vs After Recovery Proof** card—showing the green → red → green timeline arc, clickable `Evidence` PID/TID/CHID chips, and live verified recovery (`Brake p99: 11,285 μs → 273 μs (-97.6%)`, `Deadlocks: 1 → 0`, `Anomalies: 1 → 0`; peak stall recovery measured `1,203,329 μs → 173 μs (-100.0%)` in `230 ms`):

   ![Live QNX 8.0 v2 Quantitative Before vs After Recovery Proof](assets/live_qnx8_v2_04_recovery_proof.png)

### 4. Time-Travel Scrubbing, Perfetto Export & the `qnx-lens` CLI

Pause and drag the **Time-Travel Scrubber** back to any red anomaly frame to inspect historical state or re-run diagnosis at that exact `historyIndex`. Click **Export Perfetto** (or use the CLI below) to generate a Chrome Trace Event JSON directly openable in `https://ui.perfetto.dev` (verified live on QNX 8.0: `28` processes, `154` threads, `unpairedFlows: 0`):

```bash
# Check live QNX 8.0 status directly over TCP (:9876)
npm --prefix host run cli -- status --target 127.0.0.1:9876

# CI health gate: exit 0=healthy, 1=warning, 2=critical deadlock/PI, 3=error
# Also emits a Markdown Incident Report with git-apply-verified C diffs
npm --prefix host run cli -- doctor --target 127.0.0.1:9876 --report incident.md

# Record live frames and export to Perfetto Chrome Trace JSON
npm --prefix host run cli -- record --target 127.0.0.1:9876 --duration 3s --out capture.qnxlens.ndjson
npm --prefix host run cli -- export-perfetto --in capture.qnxlens.ndjson --out trace.perfetto.json
```

<aside class="positive">
<strong>Real QNX 8.0 Golden Recordings &amp; Drag-and-Drop Replay:</strong> All three bundled <code>host/recordings/*.qnxlens.ndjson</code> files were captured live on QNX OS 8.0.0 (<code>procnto-smp-instr</code>, <code>x86_64</code>) in QEMU 11.1.4. You can drag-and-drop any <code>.qnxlens.ndjson</code> capture directly into the Connection modal for instant team post-mortem replay.
</aside>

### Verify Checkpoint

Run `qnx-lens doctor` against the real golden deadlock capture to confirm CI exit code `2` and verify `/api/health`:

```bash
npm --prefix host run cli -- doctor --file host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson; echo "exit=$?"
# Expected: critical IPC_DEADLOCK report and exit=2
```

---

## Connect an AI Agent (Claude / Gemini / Cursor) via the QNX-Lens MCP Server
Duration: 4:00

Static code-porting assistants cannot see what your QNX microkernel is actually doing at runtime. **QNX-Lens ships a standards-compliant Model Context Protocol (MCP) server** (`@qnx-lens/mcp`) that gives Claude Desktop, Claude Code, Gemini CLI, or Cursor direct, live read/verify access to the running QNX 8.0 bridge.

### 1. Register the MCP Server

Ensure `@qnx-lens/bridge` is running on `http://127.0.0.1:4173` (in `live`, `mock`, or `replay` mode), then add this entry to your MCP client config (for example `~/.claude.json`, Claude Desktop `claude_desktop_config.json`, or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "qnx-lens": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/qnx-lens/host/packages/mcp/dist/index.js"
      ],
      "env": {
        "QNX_LENS_BRIDGE_URL": "http://127.0.0.1:4173"
      }
    }
  }
}
```

### 2. The 9 Live QNX 8.0 Runtime MCP Tools

| MCP Tool | Parameters | Purpose |
|---|---|---|
| `qnx_get_system_overview` | *(none)* | Target arch, kernel (`procnto-smp-instr`), `--secure-procfs` scope, APS status, active faults & anomaly summary |
| `qnx_get_ipc_graph` | `only_blocked?` | Full Wait-For DAG (`nodes`, `edges` with `SEND`/`REPLY` + `chid`, and active PI boosts); optionally filter to blocked edges |
| `qnx_detect_anomalies` | `include_diagnosis?`, `question?` | Live deadlock cycles, priority inversions, stalls, APS saturation, deadline misses, `evidence_refs`, and `git apply`-verified `fix_patches` (`diff` blocks) |
| `qnx_inspect_aps_and_rt` | *(none)* | Per-partition APS budget vs actual usage, critical time & bankruptcies (or POSIX RT CPU fallback) |
| `qnx_get_process_threads` | `pid?`, `process_name?` | Deep `/proc/{pid}/as` thread table for any OS or user process (`state`, `priority`, `real_priority`, `blocked.*`) |
| `qnx_capture_trace_burst` | `duration_ms?` (`100–5000`) | Triggers an on-target 1-second `tracelogger` + `traceprinter` kernel trace burst |
| `qnx_run_chaos_experiment` | `scenario`, `delay_ms?` | Injects a controlled chaos fault (`stall_reply`, `ipc_deadlock`, `prio_inversion`, `cpu_hog`) via `/dev/qnxlens` |
| `qnx_clear_fault_and_verify` | `verify_wait_ms?` (`800`), `latency_threshold_us?` (`2000`) | Captures `before` baseline, clears the fault, polls `/api/state`, and returns quantitative `before`/`after`/`delta` proof (`latencyReductionPct`, `deadlocksResolved`, `anomaliesResolved`, `verified`) |
| `qnx_export_incident_report` | `question?`, `history_index?`, `save_path?` | Generates a GitHub-flavored Markdown incident report (current or historical time-travel frame) with `git apply` C diffs and verification checklist; confines optional `save_path` to `cwd` / `os.tmpdir()` |

### 3. Try an End-to-End Agentic Debugging Prompt

Ask your connected AI assistant:

> "Inject an `ipc_deadlock` chaos experiment on QNX 8.0 using QNX-Lens, inspect the IPC Wait-For graph and blocked threads of `lidar_resmgr` and `planner_node`, export a Markdown incident report with the C unified diff, then clear the fault and verify `brake_ctrl` recovers under 2ms."

Watch your agent autonomously sequence:
1. `qnx_run_chaos_experiment({ scenario: "ipc_deadlock" })`
2. `qnx_detect_anomalies({ include_diagnosis: true })` + `qnx_get_process_threads({ process_name: "lidar_resmgr" })`
3. `qnx_export_incident_report({ save_path: "./deadlock-incident.md" })` → saves a ready-to-paste GitHub/Jira report with `git apply`-verified diffs
4. `qnx_clear_fault_and_verify({ verify_wait_ms: 1000, latency_threshold_us: 2000 })` → confirms `verified: true` with exact `before`/`after`/`delta` latency reduction!

### Verify Checkpoint

Run the automated MCP workspace test suite to confirm all 9 tools and quantitative recovery checks pass:

```bash
npm --prefix host run test -w @qnx-lens/mcp
# Expected: 19/19 MCP tool, incident-report & recovery-delta Vitest tests PASS
```

---

## Optional: Enable APS (module=aps) via mkqnximage and Deploy to Raspberry Pi 5
Duration: 3:00

By default, base QNX Everywhere SDP 8.0 does not bundle the separate **Adaptive Partitioning Scheduler** (`[module=aps]`) optional header (`sys/sched_aps.h`). QNX-Lens guards APS compilation with `__has_include` and probes runtime availability cleanly via `target/agent/aps_probe.c` (`lines 6–32`), falling back automatically to POSIX RT CPU statistics on stock QSTI:

```c
#if defined(__QNX__) && defined(__has_include) && __has_include(<sys/sched_aps.h>)
#include <sys/neutrino.h>
#include <sys/sched_aps.h>
#include <sys/syspage.h>

bool aps_probe_init(void) {
    sched_aps_info info;
    APS_INIT_DATA(&info);
    if (SchedCtl(SCHED_APS_QUERY_PARMS, &info, sizeof(info)) == EOK) {
        g_aps_available = true;
        g_window_cycles = info.windowsize_cycles > 0 ? (uint64_t)info.windowsize_cycles : 1;
        g_cycles_per_sec = (uint64_t)SYSPAGE_ENTRY(qtime)->cycles_per_sec;
        return true;
    }
    g_aps_available = false; /* ENOSYS -> graceful fallback to POSIX RT stats */
    return false;
}
#endif
```

### 1. Build a Custom `[module=aps]` QEMU Image with `mkqnximage`

On a host with QNX SDP 8.0 installed (or inside `infra/docker-slim/Dockerfile`):

```bash
source ~/qnx800/qnxsdp-env.sh
mkdir -p ~/qnx8-aps-qemu && cd ~/qnx8-aps-qemu
mkqnximage --type=qemu --arch=aarch64le --build
```

Edit `output/build/ifs.build` so the microkernel line loads `[module=aps]`:

```text
[virtual=aarch64le,raw +compress] boot = {
    startup-qemu-virt
    PATH=/proc/boot:/bin:/usr/bin LD_LIBRARY_PATH=/proc/boot:/lib:/usr/lib procnto-smp-instr [module=aps]
}
```

Rebuild (`mkqnximage --build`) and boot with `./infra/run_qemu.sh`. Once booted as `root`, create the three mixed-criticality partitions and launch the demo rig inside them:

```sh
aps create -b 40 SafetyBrake
aps create -b 30 SensorPipeline
aps create -b 20 Infotainment
aps show -l

cd /home/qnxuser/qnx-lens-target
./demo_rig/run_demo_rig.sh start --aps
./build/qnx-lens-agent --port 9876 --interval 200
```

Now trigger **CPU Hog (APS Test)** in QNX-Lens: `Infotainment` saturates at its 20% budget ceiling while `SafetyBrake` stays locked below 1 ms with zero deadline misses!

### 2. Deploy the Same Binaries to a Raspberry Pi 5

Because `target/` has zero external dependencies beyond `libc`, `libpthread`, and `libsocket`, the exact same ARM64 (`aarch64le`) binaries run unmodified on a **Raspberry Pi 5 running QNX 8.0**:

```bash
# Option A: Cross-compile on host with QNX SDP 8.0 qcc
source ~/qnx800/qnxsdp-env.sh
make -C target ARCH=aarch64le

# Option B: Deploy & compile directly on Raspberry Pi 5 over SSH
QNX_TARGET_HOST=RPI5_IP QNX_TARGET_PORT=22 ./infra/deploy_to_qnx.sh --start
```

Then point `@qnx-lens/bridge` at your Raspberry Pi 5:

```bash
QNX_LENS_MODE=live QNX_TARGET_HOST=RPI5_IP QNX_TARGET_PORT=9876 npm run dev:live
```

### Verify Checkpoint

Confirm APS partition visibility (when `[module=aps]` is loaded) or clean POSIX RT fallback, and verify full end-to-end compliance on host:

```bash
curl -s http://127.0.0.1:4173/api/aps && ./scripts/check_compliance.sh
# Expected: JSON with apsEnabled + partitions/processCpu, and "[compliance] PASS"
```

### Congratulations!

You have booted QNX OS 8.0 on QEMU, built thread-safe Resource Managers, probed live microkernel IPC and Priority Inheritance directly from `/proc/<pid>/as`, caught a real cross-process IPC deadlock with `tracelogger`, connected an AI agent via MCP, and learned how to enforce APS CPU budgets on QEMU or Raspberry Pi 5.

### Next Steps & Resources

- **QNX-Lens Repository**: Explore the full ANSI C11 target probe (`target/`) and TypeScript host workbench (`host/`).
- **QNX OS 8.0 Documentation**: [Resource Managers](https://www.qnx.com/developers/docs/8.0/) · [Adaptive Partitioning](https://www.qnx.com/developers/docs/8.0/) · [System Analysis Toolkit (`tracelogger`)](https://www.qnx.com/developers/docs/8.0/).
- **Contribute to QNX Codelabs**: Follow [`github.com/qnx/codelabs`](https://github.com/qnx/codelabs) to share your own QNX 8.0 tutorials.
