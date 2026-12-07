import { useSyncExternalStore } from "react";

/**
 * Tiny external store that mirrors the time-travel cursor owned by
 * `useTelemetry`, so the Copilot can scope diagnosis / incident reports to the
 * scrubbed frame without new props threaded through App.
 */
export interface TimeTravelState {
  isPaused: boolean;
  /** Index into /api/history while paused or scrubbed; null when following live. */
  scrubIndex: number | null;
  /** History index the current diagnosis was computed for; null = live. */
  diagnosisIndex: number | null;
}

let state: TimeTravelState = {
  isPaused: false,
  scrubIndex: null,
  diagnosisIndex: null
};

const listeners = new Set<() => void>();

export function setTimeTravelState(patch: Partial<TimeTravelState>): void {
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof TimeTravelState>) {
    if (patch[key] !== undefined && patch[key] !== state[key]) {
      changed = true;
    }
  }
  if (!changed) return;
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function getTimeTravelState(): TimeTravelState {
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** History index to send to the Bridge for the frame currently on screen. */
export function activeHistoryIndex(s: TimeTravelState = state): number | undefined {
  return s.isPaused && s.scrubIndex !== null ? s.scrubIndex : undefined;
}

export function useTimeTravelState(): TimeTravelState {
  return useSyncExternalStore(subscribe, getTimeTravelState, getTimeTravelState);
}
