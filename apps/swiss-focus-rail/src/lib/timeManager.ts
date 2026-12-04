// ---------------------------------------------------------------------------
// Read-only bridge to the Pomo Time Manager.
//
// We poll GET /api/status (via the Vite "/tm" proxy) for the current focus
// session. When linked, this is the single clock that drives the train — the
// rail does NOT run its own timer. We never write to the Time Manager.
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import type { TmDrive } from "../types";

// In dev the rail runs on :4436 and reaches the Time Manager through the Vite
// "/tm" proxy. In the production build the rail is served by the Pomo
// server itself (under /rail), so the Time Manager API is same-origin at /api.
const TM_BASE = import.meta.env.DEV ? "/tm" : "";

export async function fetchTmStatus(signal?: AbortSignal): Promise<TmDrive> {
  const res = await fetch(`${TM_BASE}/api/status`, { signal });
  if (!res.ok) throw new Error(`Time Manager HTTP ${res.status}`);
  const j = (await res.json()) as {
    state?: string;
    active?: {
      id?: string;
      elapsedSeconds?: number;
      taskTitle?: string;
      task_title?: string;
      title?: string;
      mode?: string;
    } | null;
  };
  const active = j.active ?? null;
  const state: TmDrive["state"] =
    j.state === "running" ? "running" : j.state === "paused" ? "paused" : "idle";
  return {
    state,
    elapsedSeconds: active?.elapsedSeconds ?? 0,
    sessionId: active?.id ?? null,
    taskTitle: active?.taskTitle ?? active?.task_title ?? active?.title ?? null,
    mode: active?.mode ?? null,
  };
}

export interface TmLink {
  /** True once a poll has succeeded; false if the Time Manager is unreachable. */
  reachable: boolean;
  /** Latest status, or null while unreachable / before the first poll. */
  drive: TmDrive | null;
}

/**
 * Poll the Time Manager while `enabled`. Returns reachability + latest status.
 * A short interval keeps the train responsive to start/pause without hammering
 * the production server.
 */
export function useTimeManager(enabled: boolean, intervalMs = 1000): TmLink {
  const [link, setLink] = useState<TmLink>({ reachable: false, drive: null });

  useEffect(() => {
    if (!enabled) {
      setLink({ reachable: false, drive: null });
      return;
    }
    let stopped = false;
    const ac = new AbortController();

    const poll = async () => {
      try {
        const drive = await fetchTmStatus(ac.signal);
        if (!stopped) setLink({ reachable: true, drive });
      } catch {
        if (!stopped) setLink({ reachable: false, drive: null });
      }
    };

    poll();
    const handle = window.setInterval(poll, intervalMs);
    return () => {
      stopped = true;
      ac.abort();
      window.clearInterval(handle);
    };
  }, [enabled, intervalMs]);

  return link;
}
