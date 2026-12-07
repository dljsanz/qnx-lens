import { useEffect, useRef, useState } from "react";
import type { EnrichedTelemetry, TargetProbeResult } from "@qnx-lens/shared";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FileCode2,
  Loader2,
  PlayCircle,
  Radio,
  Server,
  Terminal,
  Upload,
  Wifi,
  X,
  XCircle
} from "lucide-react";
import type { ModeSwitchRequest } from "../hooks/useTelemetry";

interface ConnectionModalProps {
  open: boolean;
  telemetry: EnrichedTelemetry | null;
  recordings: string[];
  busyAction: string | null;
  onClose: () => void;
  onSwitchMode: (req: ModeSwitchRequest) => Promise<void>;
  onProbeTarget: (host: string, port: number) => Promise<TargetProbeResult>;
  onUploadRecording: (filename: string, content: string) => Promise<unknown>;
}

type ModalTab = "live" | "replay" | "mock";
type TargetPreset = "qemu" | "rpi5" | "custom";
type DeployArch = "x86_64" | "aarch64le";

function parseHostPort(addr: string | undefined): { host: string; port: string } {
  if (!addr) return { host: "127.0.0.1", port: "9876" };
  const idx = addr.lastIndexOf(":");
  if (idx > 0 && idx < addr.length - 1) {
    return { host: addr.slice(0, idx), port: addr.slice(idx + 1) };
  }
  return { host: "127.0.0.1", port: "9876" };
}

export function ConnectionModal({
  open,
  telemetry,
  recordings,
  busyAction,
  onClose,
  onSwitchMode,
  onProbeTarget,
  onUploadRecording
}: ConnectionModalProps) {
  const currentMode = telemetry?.connection.mode ?? "mock";
  const initialAddr = parseHostPort(telemetry?.connection.targetAddr);

  const [tab, setTab] = useState<ModalTab>(currentMode);
  const [preset, setPreset] = useState<TargetPreset>("qemu");
  const [host, setHost] = useState(initialAddr.host);
  const [port, setPort] = useState(initialAddr.port);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<TargetProbeResult | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployArch, setDeployArch] = useState<DeployArch>("x86_64");
  const [copiedDeploy, setCopiedDeploy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(currentMode);
    setProbeResult(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentMode, onClose, open]);

  if (!open) return null;

  const selectPreset = (next: TargetPreset) => {
    setPreset(next);
    setProbeResult(null);
    if (next === "qemu") {
      setHost("127.0.0.1");
      setPort("9876");
    } else if (next === "rpi5") {
      setHost("qnxpi.local");
      setPort("9876");
    }
  };

  const handleTestConnection = async () => {
    setProbing(true);
    setProbeResult(null);
    const parsedPort = Number(port) || 9876;
    const res = await onProbeTarget(host.trim() || "127.0.0.1", parsedPort);
    setProbeResult(res);
    setProbing(false);
  };

  const handleConnectLive = async () => {
    await onSwitchMode({
      mode: "live",
      targetHost: host.trim() || "127.0.0.1",
      targetPort: Number(port) || 9876
    });
    onClose();
  };

  const handlePickRecording = async (file: string) => {
    await onSwitchMode({ mode: "replay", replayFile: file });
    onClose();
  };

  const handleSwitchMock = async () => {
    await onSwitchMode({ mode: "mock" });
    onClose();
  };

  const handleLocalUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      if (content) {
        const res = await onUploadRecording(file.name, content);
        if (res) onClose();
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const deploySnippet =
    deployArch === "x86_64"
      ? `# QNX 8.0 QSTI in QEMU (x86_64): sync sources, build self-hosted, start as root
./infra/deploy_to_qnx.sh --start
# or cross-compile with SDP 8.0 qcc and copy manually:
make -C target ARCH=x86_64
scp -P 2222 target/build/qnx-lens-agent qnxuser@127.0.0.1:/tmp/
ssh -t -p 2222 qnxuser@127.0.0.1 "su root -c '/tmp/qnx-lens-agent --port 9876 --interval 200'"`
      : `# QNX 8.0 on Raspberry Pi 5 / ARM64 (aarch64le): cross-compile with SDP 8.0 qcc
make -C target ARCH=aarch64le
scp target/build/qnx-lens-agent qnxuser@qnxpi.local:/tmp/
ssh -t qnxuser@qnxpi.local "su root -c '/tmp/qnx-lens-agent --port 9876 --interval 200'"`;

  const handleCopyDeploy = async () => {
    try {
      await navigator.clipboard.writeText(deploySnippet);
      setCopiedDeploy(true);
      window.setTimeout(() => setCopiedDeploy(false), 1800);
    } catch {
      // Clipboard may be unavailable
    }
  };

  const isSwitching = Boolean(busyAction?.startsWith("mode:"));

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="conn-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Target Connection & Telemetry Source Switcher"
      >
        <div className="modal-head">
          <div className="panel-title-group">
            <Server size={14} className="text-cyan" />
            <h2 className="panel-title">Telemetry source</h2>
          </div>
          <button
            type="button"
            className="btn-icon-close"
            onClick={onClose}
            aria-label="Close modal"
          >
            <X size={16} />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="modal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "live"}
            className={`modal-tab ${tab === "live" ? "is-active" : ""}`}
            onClick={() => setTab("live")}
          >
            <Wifi size={13} />
            <span>Live QNX Target (TCP)</span>
            {currentMode === "live" && (
              <span className="active-pip active-pip--emerald" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "replay"}
            className={`modal-tab ${tab === "replay" ? "is-active" : ""}`}
            onClick={() => setTab("replay")}
          >
            <PlayCircle size={13} />
            <span>Offline Replay (.ndjson)</span>
            {currentMode === "replay" && (
              <span className="active-pip active-pip--amber" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "mock"}
            className={`modal-tab ${tab === "mock" ? "is-active" : ""}`}
            onClick={() => setTab("mock")}
          >
            <Cpu size={13} />
            <span>Mock Simulator</span>
            {currentMode === "mock" && (
              <span className="active-pip active-pip--cyan" />
            )}
          </button>
        </div>

        <div className="modal-body">
          {tab === "live" && (
            <div className="modal-section">
              <div className="section-label">Presets</div>
              <div className="preset-row">
                <button
                  type="button"
                  className={`preset-btn ${preset === "qemu" ? "is-active" : ""}`}
                  onClick={() => selectPreset("qemu")}
                >
                  <strong>Local QEMU</strong>
                  <span className="mono">127.0.0.1:9876</span>
                </button>
                <button
                  type="button"
                  className={`preset-btn ${preset === "rpi5" ? "is-active" : ""}`}
                  onClick={() => selectPreset("rpi5")}
                >
                  <strong>Raspberry Pi 5</strong>
                  <span className="mono">qnxpi.local:9876</span>
                </button>
                <button
                  type="button"
                  className={`preset-btn ${preset === "custom" ? "is-active" : ""}`}
                  onClick={() => selectPreset("custom")}
                >
                  <strong>Custom</strong>
                  <span className="mono">TCP NDJSON v1</span>
                </button>
              </div>

              <div className="target-inputs">
                <label className="field-group field-group--host">
                  <span className="field-label">Host / IP</span>
                  <input
                    type="text"
                    className="modal-input mono"
                    value={host}
                    onChange={(e) => {
                      setHost(e.target.value);
                      setPreset("custom");
                    }}
                    placeholder="127.0.0.1"
                  />
                </label>

                <label className="field-group field-group--port">
                  <span className="field-label">Port</span>
                  <input
                    type="number"
                    className="modal-input mono"
                    value={port}
                    onChange={(e) => {
                      setPort(e.target.value);
                      setPreset("custom");
                    }}
                    placeholder="9876"
                  />
                </label>
              </div>

              <div className="modal-actions-row">
                <button
                  type="button"
                  className="btn-modal-secondary"
                  onClick={() => void handleTestConnection()}
                  disabled={probing || isSwitching}
                >
                  {probing ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <Radio size={14} />
                  )}
                  <span>{probing ? "Probing TCP..." : "Test Connection"}</span>
                </button>

                <button
                  type="button"
                  className="btn-modal-primary"
                  onClick={() => void handleConnectLive()}
                  disabled={isSwitching}
                >
                  {isSwitching ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <Wifi size={14} />
                  )}
                  <span>Connect Live</span>
                </button>
              </div>

              {/* Probe Result */}
              {probeResult && (
                <div
                  className={`probe-card ${
                    probeResult.ok ? "probe-card--ok" : "probe-card--err"
                  }`}
                >
                  <div className="probe-head">
                    {probeResult.ok ? (
                      <CheckCircle2 size={14} className="text-emerald" />
                    ) : (
                      <XCircle size={14} className="text-crimson" />
                    )}
                    <span className="mono">
                      {probeResult.ok
                        ? `Connected · ${probeResult.host}:${probeResult.port} (${probeResult.rttMs ?? 0} ms)`
                        : `Unreachable · ${probeResult.host}:${probeResult.port}`}
                    </span>
                    {probeResult.protocolVerified && (
                      <span className="pill pill--emerald mono">
                        NDJSON v1
                      </span>
                    )}
                  </div>
                  {probeResult.ok && probeResult.hostInfo ? (
                    <div className="probe-grid mono">
                      <span>
                        OS: <strong>QNX {probeResult.hostInfo.qnx_ver}</strong>
                      </span>
                      <span>
                        Arch: <strong>{probeResult.hostInfo.arch}</strong>
                      </span>
                      <span>
                        Kernel: <strong>{probeResult.hostInfo.kernel}</strong>
                      </span>
                      <span>
                        procfs: <strong>{probeResult.hostInfo.procfs_scope}</strong>
                      </span>
                      <span>
                        Processes: <strong>{probeResult.processCount ?? "?"}</strong>
                      </span>
                      <span>
                        APS:{" "}
                        <strong>
                          {probeResult.hostInfo.aps_enabled ? "ON" : "POSIX RT"}
                        </strong>
                      </span>
                    </div>
                  ) : (
                    <div className="probe-err-msg mono">
                      {probeResult.error ??
                        "Connection refused or timed out waiting for snapshot frame."}
                    </div>
                  )}
                </div>
              )}

              {/* Collapsible Deploy Agent Snippet */}
              <div className="deploy-box">
                <button
                  type="button"
                  className="deploy-toggle"
                  onClick={() => setDeployOpen((o) => !o)}
                >
                  {deployOpen ? (
                    <ChevronDown size={13} />
                  ) : (
                    <ChevronRight size={13} />
                  )}
                  <Terminal size={13} className="text-cyan" />
                  <span>Deploy Agent to QNX Target</span>
                  <span className="deploy-hint mono">
                    qnx-lens-agent · :9876
                  </span>
                </button>

                {deployOpen && (
                  <div className="deploy-content">
                    <div className="deploy-toolbar">
                      <div className="filter-pills">
                        {(["x86_64", "aarch64le"] as const).map((arch) => (
                          <button
                            key={arch}
                            type="button"
                            className={`filter-pill mono ${
                              deployArch === arch ? "is-active" : ""
                            }`}
                            onClick={() => setDeployArch(arch)}
                          >
                            {arch}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="btn-copy mono"
                        onClick={() => void handleCopyDeploy()}
                      >
                        {copiedDeploy ? (
                          <>
                            <Check size={11} className="text-emerald" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy size={11} />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="c-code-block mono">
                      <code>{deploySnippet}</code>
                    </pre>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "replay" && (
            <div className="modal-section">
              <div className="replay-modal-head">
                <div className="section-label">
                  Recordings ({recordings.length})
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".ndjson,.json,.txt"
                  style={{ display: "none" }}
                  onChange={handleLocalUpload}
                />
                <button
                  type="button"
                  className="btn-modal-secondary btn-modal-sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busyAction === "upload"}
                >
                  {busyAction === "upload" ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Upload size={13} />
                  )}
                  <span>Upload .ndjson</span>
                </button>
              </div>

              {recordings.length === 0 ? (
                <div className="inspector-muted-box mono">
                  No recordings found. Upload or drop a .qnxlens.ndjson file.
                </div>
              ) : (
                <div className="recording-cards">
                  {recordings.map((file) => {
                    const isActive =
                      currentMode === "replay" &&
                      telemetry?.connection.replayFile === file;
                    return (
                      <button
                        key={file}
                        type="button"
                        className={`recording-card ${isActive ? "is-active" : ""}`}
                        onClick={() => void handlePickRecording(file)}
                        disabled={isSwitching}
                      >
                        <FileCode2 size={15} className="text-amber" />
                        <div className="recording-card-body">
                          <div className="recording-card-name mono">{file}</div>
                          <div className="recording-card-sub">
                            {file.includes("deadlock")
                              ? "IPC deadlock + PI"
                              : file.includes("prio")
                                ? "Priority inversion"
                                : "50 Hz baseline + PI"}
                          </div>
                        </div>
                        {isActive && (
                          <span className="pill pill--amber mono">Active</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {tab === "mock" && (
            <div className="modal-section">
              <div className="mock-card">
                <div className="mock-card-title">QNX 8.0 Simulator</div>
                <div className="mock-specs mono">
                  <span>6 processes</span>
                  <span>·</span>
                  <span>4 APS partitions</span>
                  <span>·</span>
                  <span>50 Hz loop + 4 fault modes</span>
                </div>
                <button
                  type="button"
                  className="btn-modal-primary"
                  onClick={() => void handleSwitchMock()}
                  disabled={isSwitching}
                >
                  {isSwitching ? (
                    <Loader2 size={14} className="spin" />
                  ) : (
                    <Cpu size={14} />
                  )}
                  <span>
                    {currentMode === "mock"
                      ? "Reload mock simulator"
                      : "Switch to mock simulator"}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
