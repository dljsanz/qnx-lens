# Enabling Adaptive Partitioning Scheduler (APS) in QNX 8.0 QEMU

By default, QNX-Lens probes `SchedCtl(SCHED_APS_QUERY_PARMS)` at startup:

- **If `[module=aps]` is present in the booted IFS**: `qnx-lens-agent` streams real-time per-partition budgets, sliding-window CPU usage, critical budgets, and bankruptcy counters (`aps_enabled: true`).
- **If `[module=aps]` is NOT present (`ENOSYS`)**: `qnx-lens-agent` degrades gracefully (`aps_enabled: false`) and streams per-process POSIX real-time priority (`SCHED_FIFO`/`SCHED_RR`) and `sutime` CPU utilization instead.

## How to Enable `[module=aps]` with `mkqnximage`

When generating a custom QEMU image with QNX SDP 8.0 host tools:

1. Source your QNX SDP 8.0 environment:
   ```bash
   source ~/qnx800/qnxsdp-env.sh
   ```
2. Create an image directory and generate a QEMU image (`aarch64le` or `x86_64`):
   ```bash
   mkdir -p ~/qnx8-aps-qemu && cd ~/qnx8-aps-qemu
   mkqnximage --type=qemu --arch=aarch64le --build
   ```
3. In the generated IFS buildfile (`output/build/ifs.build`), ensure the microkernel line includes the APS module:
   ```text
   [virtual=aarch64le,raw +compress] boot = {
       startup-qemu-virt
       PATH=/proc/boot:/bin:/usr/bin LD_LIBRARY_PATH=/proc/boot:/lib:/usr/lib procnto-smp-instr [module=aps]
   }
   ```
4. Rebuild the IFS (`mkqnximage --build`) and boot with `infra/run_qemu.sh`.
5. Once booted as `root`, create the mixed-criticality partitions used by `demo_rig`:
   ```sh
   aps create -b 40 SafetyBrake
   aps create -b 30 SensorPipeline
   aps create -b 20 Infotainment
   aps show -l
   ```
   Then run `./demo_rig/run_demo_rig.sh start --aps` so each process joins its dedicated APS partition.
