import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeadlockCycle,
  IpcEdge,
  IpcNode,
  PriorityInheritanceEvent,
  ProcessRole
} from "@qnx-lens/shared";
import {
  AlertOctagon,
  Eye,
  Layers,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  Search,
  Sparkles,
  X
} from "lucide-react";

export type GraphStatus = "ready" | "waiting" | "offline";

interface IpcGraphProps {
  nodes: IpcNode[];
  edges: IpcEdge[];
  deadlocks: DeadlockCycle[];
  piEvents: PriorityInheritanceEvent[];
  selectedPid: number | null;
  onSelectPid: (pid: number | null) => void;
  onInspectPid?: (pid: number) => void;
  status?: GraphStatus;
}

interface PositionedNode {
  node: IpcNode;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
}

interface RenderedEdge {
  edge: IpcEdge;
  d: string;
  labelX: number;
  labelY: number;
  labelW: number;
  labelText: string;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ViewState {
  k: number;
  x: number;
  y: number;
}

const LANES: Array<{
  key: string;
  label: string;
  roles: ProcessRole[];
  accent: string;
}> = [
  { key: "safety", label: "Safety", roles: ["safety"], accent: "#34d399" },
  { key: "resmgr", label: "Resource managers", roles: ["resmgr"], accent: "#60a5fa" },
  { key: "compute", label: "Compute", roles: ["compute"], accent: "#818cf8" },
  { key: "noncritical", label: "Non-critical", roles: ["noncritical"], accent: "#94a3b8" },
  { key: "kernel", label: "Kernel / system", roles: ["kernel", "system"], accent: "#64748b" }
];

const NODE_W = 140;
const NODE_H = 82;
const LANE_X0 = 12;
const LANE_STEP = 184;
const SVG_W = LANE_X0 * 2 + LANE_STEP * (LANES.length - 1) + NODE_W;
const ROW_GAP = 28;
const TOP = 44;
const BOTTOM = 20;
const BAND_TITLE_H = 34;
const MIN_K = 0.5;
const MAX_K = 3;

// Approximate glyph widths for SVG text budgeting (font sizes set in styles.css)
const NAME_CHAR_W = 7.1;
const MONO_CHAR_W = 5.9;
const LABEL_CHAR_W = 5.9;

const COLOR_IPC = "var(--blue)";
const COLOR_PI = "var(--cyan)";
const COLOR_DEAD = "var(--crimson)";

function laneIndexForRole(role: ProcessRole): number {
  const idx = LANES.findIndex((l) => l.roles.includes(role));
  return idx >= 0 ? idx : LANES.length - 1;
}

function laneX(idx: number): number {
  return LANE_X0 + idx * LANE_STEP;
}

function fitText(text: string, maxPx: number, charW: number): string {
  const maxChars = Math.max(3, Math.floor(maxPx / charW));
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Intersect ray from rect center toward (tx, ty) with rect padded by `pad`. */
function rectAnchor(
  rect: { cx: number; cy: number; w: number; h: number },
  tx: number,
  ty: number,
  pad = 4
): { x: number; y: number } {
  const dx = tx - rect.cx;
  const dy = ty - rect.cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    return { x: rect.cx, y: rect.cy };
  }
  const hw = rect.w / 2 + pad;
  const hh = rect.h / 2 + pad;
  const sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity;
  const sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity;
  const scale = Math.min(sx, sy);
  return { x: rect.cx + dx * scale, y: rect.cy + dy * scale };
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function quadPoint(
  p0: { x: number; y: number },
  c: { x: number; y: number },
  p1: { x: number; y: number },
  t: number
): { x: number; y: number } {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * c.x + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * c.y + t * t * p1.y
  };
}

function nodeHasPi(node: IpcNode, pi: PriorityInheritanceEvent | undefined): boolean {
  return node.piActive || Boolean(pi) || node.maxEffectivePrio > node.maxBasePrio;
}

export function IpcGraph({
  nodes,
  edges,
  deadlocks,
  piEvents,
  selectedPid,
  onSelectPid,
  onInspectPid,
  status = "ready"
}: IpcGraphProps) {
  const [showAllOs, setShowAllOs] = useState(false);
  const [query, setQuery] = useState("");
  const [hoverPid, setHoverPid] = useState<number | null>(null);
  const [hoverEdgeId, setHoverEdgeId] = useState<string | null>(null);
  const [view, setView] = useState<ViewState>({ k: 1, x: 0, y: 0 });
  const [panning, setPanning] = useState(false);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{
    id: number;
    sx: number;
    sy: number;
    vx: number;
    vy: number;
    scale: number;
    moved: boolean;
  } | null>(null);

  const hasManyOsProcs = nodes.length > 8;
  const focusActive = hasManyOsProcs && !showAllOs;

  const q = query.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!q) return null;
    const set = new Set<number>();
    for (const n of nodes) {
      if (n.name.toLowerCase().includes(q) || String(n.pid).includes(q)) {
        set.add(n.pid);
      }
    }
    return set;
  }, [nodes, q]);

  const visibleNodes = useMemo(() => {
    if (!focusActive) return nodes;

    const workloadPids = new Set<number>();
    const kept = new Set<number>();

    for (const n of nodes) {
      const isWorkload =
        n.role === "safety" ||
        n.role === "resmgr" ||
        n.role === "compute" ||
        n.role === "noncritical";
      const isInteresting =
        n.inDeadlock || n.piActive || n.maxEffectivePrio > n.maxBasePrio;

      if (isWorkload || isInteresting) {
        workloadPids.add(n.pid);
        kept.add(n.pid);
      } else if (n.role !== "system" || selectedPid === n.pid) {
        kept.add(n.pid);
      }
      if (searchMatches?.has(n.pid)) kept.add(n.pid);
    }

    for (const e of edges) {
      if (
        e.inDeadlock ||
        e.priorityInherited ||
        workloadPids.has(e.fromPid) ||
        workloadPids.has(e.toPid)
      ) {
        kept.add(e.fromPid);
        kept.add(e.toPid);
      }
    }

    const filtered = nodes.filter((n) => kept.has(n.pid));
    return filtered.length > 0 ? filtered : nodes;
  }, [edges, focusActive, nodes, searchMatches, selectedPid]);

  // In All OS mode with many background services, wrap `system` processes into a full-width band
  const useSystemBand = !focusActive && visibleNodes.length > 8;

  const piByPid = useMemo(() => {
    const map = new Map<number, PriorityInheritanceEvent>();
    for (const ev of piEvents) {
      const existing = map.get(ev.pid);
      if (!existing || ev.boostDelta > existing.boostDelta) map.set(ev.pid, ev);
    }
    return map;
  }, [piEvents]);

  const layout = useMemo(() => {
    const buckets: IpcNode[][] = LANES.map(() => []);
    const band: IpcNode[] = [];
    for (const n of visibleNodes) {
      if (useSystemBand && n.role === "system") band.push(n);
      else buckets[laneIndexForRole(n.role)].push(n);
    }
    const byPrio = (a: IpcNode, c: IpcNode) =>
      c.maxEffectivePrio - a.maxEffectivePrio || a.pid - c.pid;
    for (const b of buckets) b.sort(byPrio);
    band.sort(byPrio);

    const laneRows = Math.max(2, ...buckets.map((b) => b.length));
    const laneAreaH = laneRows * NODE_H + (laneRows - 1) * ROW_GAP;
    const laneBottom = TOP + laneAreaH;

    const bandCols = LANES.length;
    const bandRows = Math.ceil(band.length / bandCols);
    const bandTop = laneBottom + BAND_TITLE_H;
    const height =
      band.length > 0
        ? bandTop + bandRows * NODE_H + (bandRows - 1) * ROW_GAP + BOTTOM + 16
        : laneBottom + BOTTOM + 16;

    const list: PositionedNode[] = [];
    const map = new Map<number, PositionedNode>();
    const place = (node: IpcNode, x: number, y: number) => {
      const pos: PositionedNode = {
        node,
        x,
        y,
        w: NODE_W,
        h: NODE_H,
        cx: x + NODE_W / 2,
        cy: y + NODE_H / 2
      };
      list.push(pos);
      map.set(node.pid, pos);
    };

    buckets.forEach((bucket, col) => {
      const colH = bucket.length * NODE_H + Math.max(0, bucket.length - 1) * ROW_GAP;
      const startY = TOP + Math.max(0, (laneAreaH - colH) / 2);
      bucket.forEach((node, row) => place(node, laneX(col), startY + row * (NODE_H + ROW_GAP)));
    });

    band.forEach((node, i) => {
      const col = i % bandCols;
      const row = Math.floor(i / bandCols);
      place(node, laneX(col), bandTop + row * (NODE_H + ROW_GAP));
    });

    return {
      positioned: list,
      nodeMap: map,
      svgHeight: height,
      laneBottom,
      bandTop: band.length > 0 ? bandTop : null,
      bandCount: band.length
    };
  }, [useSystemBand, visibleNodes]);

  const { positioned, nodeMap, svgHeight, laneBottom, bandTop, bandCount } = layout;

  // Edges: dedupe, route as quadratic curves, place labels clear of every node card and other labels
  const renderedEdges = useMemo<RenderedEdge[]>(() => {
    const dedup = new Map<string, IpcEdge>();
    for (const e of edges) {
      if (!nodeMap.has(e.fromPid) || !nodeMap.has(e.toPid)) continue;
      const key = `${e.fromPid}->${e.toPid}:${e.state}:${e.chid}`;
      const prev = dedup.get(key);
      dedup.set(
        key,
        prev
          ? {
              ...prev,
              priorityInherited: prev.priorityInherited || e.priorityInherited,
              inDeadlock: prev.inDeadlock || e.inDeadlock
            }
          : e
      );
    }
    const unique = Array.from(dedup.values());

    const pairGroups = new Map<string, IpcEdge[]>();
    for (const e of unique) {
      const k = `${Math.min(e.fromPid, e.toPid)}-${Math.max(e.fromPid, e.toPid)}`;
      const arr = pairGroups.get(k) ?? [];
      arr.push(e);
      pairGroups.set(k, arr);
    }

    // Obstacles: node cards incl. room for PI / deadlock badges above and below
    const obstacles: Rect[] = positioned.map((p) => ({
      x: p.x - 6,
      y: p.y - 16,
      w: p.w + 12,
      h: p.h + 34
    }));
    const placedLabels: Rect[] = [];

    return unique.map((edge) => {
      const from = nodeMap.get(edge.fromPid)!;
      const to = nodeMap.get(edge.toPid)!;
      const group =
        pairGroups.get(
          `${Math.min(edge.fromPid, edge.toPid)}-${Math.max(edge.fromPid, edge.toPid)}`
        ) ?? [edge];
      const idx = group.indexOf(edge);

      const dx = to.cx - from.cx;
      const dy = to.cy - from.cy;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;

      let bend = 0;
      if (group.length > 1) {
        const sign = idx % 2 === 0 ? 1 : -1;
        const mag = 46 + Math.floor(idx / 2) * 24;
        bend = sign * mag * (edge.fromPid < edge.toPid ? 1 : -1);
      } else if (Math.abs(dy) < 28) {
        bend = (Math.abs(dx) > LANE_STEP + 20 ? 56 : 38) * (ny <= 0 ? 1 : -1);
      }

      const ctrl = {
        x: (from.cx + to.cx) / 2 + nx * bend,
        y: (from.cy + to.cy) / 2 + ny * bend
      };
      const start = rectAnchor(from, ctrl.x, ctrl.y, 3);
      const end = rectAnchor(to, ctrl.x, ctrl.y, 8);

      const labelText = `${edge.state} ch${edge.chid}`;
      const labelW = Math.max(58, labelText.length * LABEL_CHAR_W + 14);
      const labelH = 18;

      let best = { x: 0, y: 0, cost: Infinity };
      const tCandidates = [0.5, 0.4, 0.6, 0.32, 0.68, 0.24, 0.76];
      const nudges = [0, 14, -14, 26, -26, 40, -40];
      search: for (const t of tCandidates) {
        const p = quadPoint(start, ctrl, end, t);
        for (const nudge of nudges) {
          const cx = p.x + nx * nudge;
          const cy = p.y + ny * nudge;
          const r: Rect = { x: cx - labelW / 2 - 2, y: cy - labelH / 2 - 2, w: labelW + 4, h: labelH + 4 };
          let cost = 0;
          for (const o of obstacles) cost += overlapArea(r, o);
          for (const o of placedLabels) cost += overlapArea(r, o) * 1.5;
          // Prefer staying on the curve when free
          const penalty = cost + Math.abs(nudge) * 0.05 + Math.abs(t - 0.5) * 2;
          if (penalty < best.cost) best = { x: cx, y: cy, cost: penalty };
          if (cost === 0) break search;
        }
      }
      placedLabels.push({
        x: best.x - labelW / 2 - 2,
        y: best.y - labelH / 2 - 2,
        w: labelW + 4,
        h: labelH + 4
      });

      const d = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
      return { edge, d, labelX: best.x, labelY: best.y, labelW, labelText };
    });
  }, [edges, nodeMap, positioned]);

  // Transitive upstream/downstream wait-for chain for hover highlighting
  const chain = useMemo(() => {
    if (hoverPid === null && hoverEdgeId === null) return null;
    const outgoing = new Map<number, RenderedEdge[]>();
    const incoming = new Map<number, RenderedEdge[]>();
    for (const re of renderedEdges) {
      const o = outgoing.get(re.edge.fromPid) ?? [];
      o.push(re);
      outgoing.set(re.edge.fromPid, o);
      const i = incoming.get(re.edge.toPid) ?? [];
      i.push(re);
      incoming.set(re.edge.toPid, i);
    }

    const pids = new Set<number>();
    const edgeIds = new Set<string>();

    const walk = (startPid: number, dir: "down" | "up") => {
      const queue = [startPid];
      const seen = new Set<number>([startPid]);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        pids.add(cur);
        const next = dir === "down" ? outgoing.get(cur) : incoming.get(cur);
        for (const re of next ?? []) {
          edgeIds.add(re.edge.id);
          const peer = dir === "down" ? re.edge.toPid : re.edge.fromPid;
          if (!seen.has(peer)) {
            seen.add(peer);
            queue.push(peer);
          }
        }
      }
    };

    if (hoverPid !== null) {
      walk(hoverPid, "down");
      walk(hoverPid, "up");
    } else if (hoverEdgeId !== null) {
      const re = renderedEdges.find((r) => r.edge.id === hoverEdgeId);
      if (!re) return null;
      edgeIds.add(re.edge.id);
      walk(re.edge.toPid, "down");
      walk(re.edge.fromPid, "up");
    }
    return { pids, edgeIds };
  }, [hoverEdgeId, hoverPid, renderedEdges]);

  const relatedPids = useMemo(() => {
    if (selectedPid === null) return null;
    const set = new Set<number>([selectedPid]);
    for (const e of edges) {
      if (e.fromPid === selectedPid) set.add(e.toPid);
      if (e.toPid === selectedPid) set.add(e.fromPid);
    }
    return set;
  }, [edges, selectedPid]);

  const nodeOpacity = (pid: number): number => {
    if (chain) return chain.pids.has(pid) ? 1 : 0.2;
    if (searchMatches) return searchMatches.has(pid) ? 1 : 0.28;
    if (relatedPids) return relatedPids.has(pid) ? 1 : 0.35;
    return 1;
  };

  const edgeOpacity = (e: IpcEdge): number => {
    if (chain) return chain.edgeIds.has(e.id) ? 1 : 0.1;
    if (searchMatches)
      return searchMatches.has(e.fromPid) || searchMatches.has(e.toPid) ? 1 : 0.15;
    if (selectedPid !== null)
      return e.fromPid === selectedPid || e.toPid === selectedPid ? 1 : 0.18;
    return 1;
  };

  /* ---------- Zoom & pan ---------- */

  const hasNodes = nodes.length > 0;

  useEffect(() => {
    setView({ k: 1, x: 0, y: 0 });
  }, [focusActive]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const ctm = svg.getScreenCTM();
      if (!ctm) return;
      const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
      setView((v) => {
        const k = clamp(v.k * factor, MIN_K, MAX_K);
        const r = k / v.k;
        return { k, x: pt.x - (pt.x - v.x) * r, y: pt.y - (pt.y - v.y) * r };
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [hasNodes]);

  const zoomBy = useCallback(
    (factor: number) => {
      const cx = SVG_W / 2;
      const cy = svgHeight / 2;
      setView((v) => {
        const k = clamp(v.k * factor, MIN_K, MAX_K);
        const r = k / v.k;
        return { k, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r };
      });
    },
    [svgHeight]
  );

  const fitView = useCallback(() => setView({ k: 1, x: 0, y: 0 }), []);

  const onCanvasKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomBy(1.25);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      zoomBy(0.8);
    } else if (e.key === "0") {
      e.preventDefault();
      fitView();
    }
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const target = e.target as Element;
    const svg = svgRef.current;
    if (!svg || e.button !== 0) return;
    if (!(target === svg || target.getAttribute("data-bg") === "1")) return;
    const ctm = svg.getScreenCTM();
    dragRef.current = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      vx: view.x,
      vy: view.y,
      scale: ctm?.a || 1,
      moved: false
    };
    svg.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    if (!d.moved) {
      d.moved = true;
      setPanning(true);
    }
    setView((v) => ({ ...v, x: d.vx + dx / d.scale, y: d.vy + dy / d.scale }));
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    svgRef.current?.releasePointerCapture(e.pointerId);
    dragRef.current = null;
    setPanning(false);
    if (!d.moved && selectedPid !== null) onSelectPid(null);
  };

  /* ---------- Interaction handlers ---------- */

  const openNode = (pid: number) => {
    onSelectPid(pid);
    onInspectPid?.(pid);
  };

  const openEdge = (edge: IpcEdge) => {
    onSelectPid(edge.fromPid);
    onInspectPid?.(edge.toPid);
  };

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setQuery("");
    } else if (e.key === "Enter" && searchMatches && searchMatches.size > 0) {
      const first = nodes
        .filter((n) => searchMatches.has(n.pid))
        .sort((a, b) => a.pid - b.pid)[0];
      if (first) openNode(first.pid);
    }
  };

  const selectedNode =
    selectedPid !== null ? nodes.find((n) => n.pid === selectedPid) ?? null : null;
  const canvasTall = useSystemBand;

  return (
    <section className="panel ipc-panel">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">IPC wait-for graph</h2>
          {deadlocks.length > 0 && (
            <span className="pill pill--crimson pulse-badge mono">
              <AlertOctagon size={11} />
              Deadlock · {deadlocks.length}
            </span>
          )}
          {deadlocks.length === 0 && piEvents.length > 0 && (
            <span className="pill pill--cyan mono">
              <Sparkles size={11} />
              PI · {piEvents.length}
            </span>
          )}
        </div>

        <div className="graph-search">
          <Search size={12} className="graph-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="graph-search-input mono"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder="Find process / PID"
            aria-label="Find process by name or PID"
          />
          {q && (
            <span className="graph-search-count mono" aria-live="polite">
              {searchMatches?.size ?? 0}
            </span>
          )}
        </div>
      </div>

      <div
        className={`ipc-canvas ${canvasTall ? "ipc-canvas--tall" : ""} ${
          panning ? "is-panning" : ""
        }`}
        tabIndex={hasNodes ? 0 : -1}
        onKeyDown={onCanvasKeyDown}
        aria-label="IPC graph canvas. Use plus, minus and zero keys to zoom."
      >
        {!hasNodes ? (
          <div className="graph-empty mono">
            {status === "offline" ? (
              <>
                <Loader2 size={14} className="spin text-amber" />
                <span>Bridge offline — retrying</span>
              </>
            ) : (
              <>
                <Loader2 size={14} className="spin text-muted" />
                <span>Waiting for first snapshot</span>
              </>
            )}
          </div>
        ) : (
          <>
            <svg
              ref={svgRef}
              className="ipc-svg"
              viewBox={`0 0 ${SVG_W} ${svgHeight}`}
              preserveAspectRatio="xMidYMid meet"
              role="img"
              aria-label="QNX IPC wait-for topology"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <defs>
                <filter id="node-shadow" x="-15%" y="-15%" width="130%" height="140%">
                  <feDropShadow
                    dx="0"
                    dy="2"
                    stdDeviation="2.2"
                    floodColor="#000000"
                    floodOpacity="0.18"
                  />
                </filter>
                <filter id="glow-cyan" x="-35%" y="-35%" width="170%" height="170%">
                  <feGaussianBlur stdDeviation="3.4" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                <filter id="glow-crimson" x="-40%" y="-40%" width="180%" height="180%">
                  <feGaussianBlur stdDeviation="4.2" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                {(
                  [
                    ["arrow-ipc", COLOR_IPC, 6.5],
                    ["arrow-pi", COLOR_PI, 7],
                    ["arrow-deadlock", COLOR_DEAD, 7.5]
                  ] as const
                ).map(([id, color, size]) => (
                  <marker
                    key={id}
                    id={id}
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth={size}
                    markerHeight={size}
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill={color} />
                  </marker>
                ))}
              </defs>

              <rect
                data-bg="1"
                x={0}
                y={0}
                width={SVG_W}
                height={svgHeight}
                fill="transparent"
              />

              <g transform={`translate(${view.x.toFixed(2)} ${view.y.toFixed(2)}) scale(${view.k.toFixed(4)})`}>
                {/* Lanes */}
                {LANES.map((lane, idx) => {
                  const x = laneX(idx);
                  return (
                    <g key={lane.key} pointerEvents="none">
                      <rect
                        x={x - 6}
                        y={8}
                        width={NODE_W + 12}
                        height={laneBottom + 4}
                        rx={8}
                        fill="var(--graph-lane-bg)"
                        stroke="var(--graph-lane-border)"
                        strokeWidth={1}
                      />
                      <text x={x + 4} y={26} className="svg-lane-label" fill="var(--text-muted)">
                        {lane.label}
                      </text>
                      <rect x={x + 4} y={31} width={18} height={2} rx={1} fill={lane.accent} />
                    </g>
                  );
                })}

                {bandTop !== null && (
                  <g pointerEvents="none">
                    <line
                      x1={LANE_X0 - 6}
                      x2={SVG_W - LANE_X0 + 6}
                      y1={bandTop - 22}
                      y2={bandTop - 22}
                      stroke="var(--border)"
                      strokeWidth={1}
                    />
                    <text x={LANE_X0 + 4} y={bandTop - 8} className="svg-lane-label" fill="var(--text-muted)">
                      {`System services · ${bandCount}`}
                    </text>
                  </g>
                )}

                {/* Edge curves */}
                {renderedEdges.map(({ edge, d }) => {
                  const isDead = edge.inDeadlock;
                  const isPi = edge.priorityInherited && !isDead;
                  const stroke = isDead ? COLOR_DEAD : isPi ? COLOR_PI : COLOR_IPC;
                  const marker = isDead
                    ? "url(#arrow-deadlock)"
                    : isPi
                      ? "url(#arrow-pi)"
                      : "url(#arrow-ipc)";
                  const isHot = hoverEdgeId === edge.id || Boolean(chain?.edgeIds.has(edge.id));
                  return (
                    <g
                      key={edge.id}
                      opacity={edgeOpacity(edge)}
                      className={`svg-edge ${isDead ? "svg-edge-deadlock" : ""}`}
                    >
                      {isDead && (
                        <path
                          d={d}
                          fill="none"
                          stroke={COLOR_DEAD}
                          strokeOpacity={0.45}
                          strokeWidth={7}
                          filter="url(#glow-crimson)"
                          pointerEvents="none"
                        />
                      )}
                      {isPi && (
                        <path
                          d={d}
                          fill="none"
                          stroke={COLOR_PI}
                          strokeOpacity={0.3}
                          strokeWidth={6}
                          filter="url(#glow-cyan)"
                          pointerEvents="none"
                        />
                      )}
                      <path
                        d={d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={(isDead ? 2.6 : isPi ? 2.2 : 1.6) + (isHot ? 0.8 : 0)}
                        strokeDasharray={isDead ? "7 4" : "6 4"}
                        markerEnd={marker}
                        className="ipc-edge-path"
                        pointerEvents="none"
                      />
                      {/* Wide invisible hit target */}
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={14}
                        className="svg-edge-hit"
                        onPointerEnter={() => setHoverEdgeId(edge.id)}
                        onPointerLeave={() => setHoverEdgeId((h) => (h === edge.id ? null : h))}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          openEdge(edge);
                        }}
                      >
                        <title>{`${edge.fromName} (${edge.fromPid}) T${edge.fromTid} → ${edge.toName} (${edge.toPid}) · ${edge.state} chid=${edge.chid}${edge.coid !== undefined ? ` coid=${edge.coid}` : ""}`}</title>
                      </path>
                    </g>
                  );
                })}

                {/* Nodes */}
                {positioned.map(({ node, x, y, w, h }) => {
                  const accent = LANES[laneIndexForRole(node.role)].accent;
                  const isSelected = selectedPid === node.pid;
                  const isMatch = Boolean(searchMatches?.has(node.pid));
                  const piEvent = piByPid.get(node.pid);
                  const hasPi = nodeHasPi(node, piEvent);
                  const piLabel = `${piEvent?.basePrio ?? node.maxBasePrio}→${piEvent?.effectivePrio ?? node.maxEffectivePrio} ↑ PI`;
                  const piPillW = piLabel.length * LABEL_CHAR_W + 14;
                  const secondLine = node.resmgrPath ?? node.role;
                  const strokeColor = node.inDeadlock
                    ? COLOR_DEAD
                    : isSelected
                      ? "var(--text-primary)"
                      : hasPi
                        ? COLOR_PI
                        : "var(--graph-node-border)";

                  return (
                    <g
                      key={node.pid}
                      transform={`translate(${x}, ${y})`}
                      className="svg-node"
                      opacity={nodeOpacity(node.pid)}
                      role="button"
                      tabIndex={0}
                      aria-label={`Inspect ${node.name}, PID ${node.pid}`}
                      onPointerEnter={() => setHoverPid(node.pid)}
                      onPointerLeave={() => setHoverPid((p) => (p === node.pid ? null : p))}
                      onFocus={() => setHoverPid(node.pid)}
                      onBlur={() => setHoverPid((p) => (p === node.pid ? null : p))}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openNode(node.pid);
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" || ev.key === " ") {
                          ev.preventDefault();
                          openNode(node.pid);
                        }
                      }}
                    >
                      <title>
                        {`${node.name} · PID ${node.pid}${node.resmgrPath ? `\n${node.resmgrPath}` : ""}\nRole ${node.role} · ${node.threadCount} threads\nPriority ${node.maxBasePrio}→${node.maxEffectivePrio} · CPU ${node.cpuPct.toFixed(1)}%`}
                      </title>

                      {node.inDeadlock && (
                        <rect
                          x={-5}
                          y={-5}
                          width={w + 10}
                          height={h + 10}
                          rx={12}
                          fill="var(--crimson-soft)"
                          stroke={COLOR_DEAD}
                          strokeWidth={2}
                          className="deadlock-ring"
                          filter="url(#glow-crimson)"
                        />
                      )}
                      {hasPi && !node.inDeadlock && (
                        <rect
                          x={-3.5}
                          y={-3.5}
                          width={w + 7}
                          height={h + 7}
                          rx={11}
                          fill="var(--cyan-soft)"
                          stroke={COLOR_PI}
                          strokeWidth={1.1}
                          strokeOpacity={0.55}
                          filter="url(#glow-cyan)"
                        />
                      )}
                      {(isSelected || isMatch) && !node.inDeadlock && (
                        <rect
                          x={-4}
                          y={-4}
                          width={w + 8}
                          height={h + 8}
                          rx={11}
                          fill="none"
                          stroke={isSelected ? "var(--text-primary)" : COLOR_PI}
                          strokeWidth={1.4}
                          strokeDasharray={isSelected ? undefined : "4 3"}
                        />
                      )}

                      <rect
                        className="svg-node-body"
                        x={0}
                        y={0}
                        width={w}
                        height={h}
                        rx={8}
                        fill={node.inDeadlock ? "var(--graph-node-deadlock-bg)" : "var(--graph-node-bg)"}
                        stroke={strokeColor}
                        strokeWidth={node.inDeadlock || hasPi || isSelected ? 1.5 : 1}
                        filter="url(#node-shadow)"
                      />
                      <rect
                        x={3}
                        y={8}
                        width={3}
                        height={h - 16}
                        rx={1.5}
                        fill={node.inDeadlock ? COLOR_DEAD : accent}
                      />

                      <text x={13} y={21} className="svg-node-name" fill="var(--text-primary)">
                        {fitText(node.name, w - 22, NAME_CHAR_W)}
                      </text>
                      <text
                        x={13}
                        y={36}
                        className="svg-node-sub"
                        fill={node.resmgrPath ? "var(--cyan)" : "var(--text-muted)"}
                      >
                        {fitText(secondLine, w - 22, MONO_CHAR_W)}
                      </text>
                      <text x={13} y={50} className="svg-node-meta" fill="var(--text-muted)">
                        {`PID ${node.pid}`}
                      </text>

                      <line
                        x1={12}
                        y1={58}
                        x2={w - 10}
                        y2={58}
                        stroke="var(--border)"
                        strokeWidth={1}
                      />
                      <text
                        x={13}
                        y={73}
                        className="svg-node-prio"
                        fill={
                          hasPi
                            ? COLOR_PI
                            : node.inDeadlock
                              ? "var(--crimson-bright)"
                              : "var(--text-secondary)"
                        }
                      >
                        {`${node.threadCount}T · P${node.maxEffectivePrio}`}
                      </text>
                      <text
                        x={w - 10}
                        y={73}
                        textAnchor="end"
                        className="svg-node-meta"
                        fill="var(--text-muted)"
                      >
                        {`${node.cpuPct.toFixed(0)}%`}
                      </text>

                      {hasPi && (
                        <g transform={`translate(${w - piPillW + 4}, -11)`}>
                          <rect
                            width={piPillW}
                            height={18}
                            rx={9}
                            fill="var(--graph-pill-pi-bg)"
                            stroke={COLOR_PI}
                            strokeWidth={1}
                          />
                          <text
                            x={piPillW / 2}
                            y={12.5}
                            textAnchor="middle"
                            className="svg-badge-text"
                            fill="var(--graph-pill-pi-text)"
                          >
                            {piLabel}
                          </text>
                        </g>
                      )}

                      {node.inDeadlock && (
                        <g
                          transform={
                            hasPi
                              ? `translate(${((w - 66) / 2).toFixed(1)}, ${h - 1})`
                              : "translate(6, -11)"
                          }
                        >
                          <rect
                            width={66}
                            height={17}
                            rx={4}
                            fill="var(--graph-pill-dead-bg)"
                            stroke={COLOR_DEAD}
                            strokeWidth={1.1}
                          />
                          <text
                            x={33}
                            y={12}
                            textAnchor="middle"
                            className="svg-badge-text"
                            fill="var(--graph-pill-dead-text)"
                          >
                            DEADLOCK
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}

                {/* Edge labels, drawn last so nothing covers them */}
                {renderedEdges.map(({ edge, labelX, labelY, labelW, labelText }) => {
                  const isDead = edge.inDeadlock;
                  const isPi = edge.priorityInherited && !isDead;
                  const stroke = isDead ? COLOR_DEAD : isPi ? COLOR_PI : COLOR_IPC;
                  return (
                    <g
                      key={`label-${edge.id}`}
                      transform={`translate(${labelX.toFixed(1)}, ${labelY.toFixed(1)})`}
                      opacity={edgeOpacity(edge)}
                      className="svg-edge-label-group"
                      onPointerEnter={() => setHoverEdgeId(edge.id)}
                      onPointerLeave={() => setHoverEdgeId((h) => (h === edge.id ? null : h))}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openEdge(edge);
                      }}
                    >
                      <rect
                        x={-labelW / 2}
                        y={-9}
                        width={labelW}
                        height={18}
                        rx={5}
                        fill={
                          isDead
                            ? "var(--graph-pill-dead-bg)"
                            : isPi
                              ? "var(--graph-pill-pi-bg)"
                              : "var(--graph-pill-bg)"
                        }
                        stroke={stroke}
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={3.4}
                        textAnchor="middle"
                        className="svg-edge-label"
                        fill={
                          isDead
                            ? "var(--graph-pill-dead-text)"
                            : isPi
                              ? "var(--graph-pill-pi-text)"
                              : "var(--graph-pill-ipc-text)"
                        }
                      >
                        {labelText}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>

            {/* Canvas overlay controls */}
            <div className="graph-overlay graph-overlay--left">
              {hasManyOsProcs && (
                <button
                  type="button"
                  className={`graph-chip ${focusActive ? "is-on" : ""}`}
                  onClick={() => setShowAllOs((v) => !v)}
                  title={focusActive ? "Show all OS processes" : "Show workload and kernel only"}
                >
                  {focusActive ? <Eye size={12} /> : <Layers size={12} />}
                  <span className="mono">
                    {focusActive
                      ? `Focus ${visibleNodes.length}/${nodes.length}`
                      : `All ${nodes.length}`}
                  </span>
                </button>
              )}
              {selectedNode && (
                <button
                  type="button"
                  className="graph-chip is-on"
                  onClick={() => onSelectPid(null)}
                  title="Clear selection"
                >
                  <span className="mono">
                    {selectedNode.name} · {selectedNode.pid}
                  </span>
                  <X size={11} />
                </button>
              )}
            </div>

            <div className="graph-overlay graph-overlay--right" role="group" aria-label="Zoom">
              <button
                type="button"
                className="graph-tool"
                onClick={() => zoomBy(0.8)}
                disabled={view.k <= MIN_K + 0.001}
                aria-label="Zoom out"
                title="Zoom out (−)"
              >
                <Minus size={12} />
              </button>
              <span className="graph-zoom-readout mono">{Math.round(view.k * 100)}%</span>
              <button
                type="button"
                className="graph-tool"
                onClick={() => zoomBy(1.25)}
                disabled={view.k >= MAX_K - 0.001}
                aria-label="Zoom in"
                title="Zoom in (+)"
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="graph-tool graph-tool--text"
                onClick={fitView}
                aria-label="Fit graph to view"
                title="Fit (0)"
              >
                <Maximize2 size={11} />
                <span>Fit</span>
              </button>
            </div>
          </>
        )}
      </div>

      <div className="ipc-legend">
        <div className="legend-items">
          <span className="legend-item">
            <span className="legend-swatch legend-swatch--blue" />
            Send / reply
          </span>
          <span className="legend-item">
            <span className="legend-swatch legend-swatch--cyan" />
            Priority inheritance
          </span>
          <span className="legend-item">
            <span className="legend-swatch legend-swatch--crimson" />
            Deadlock
          </span>
        </div>
        <div className="legend-stats mono">
          <span>
            {focusActive ? `${visibleNodes.length}/${nodes.length}` : nodes.length} procs
          </span>
          <span>·</span>
          <span>{renderedEdges.length} edges</span>
        </div>
      </div>
    </section>
  );
}
