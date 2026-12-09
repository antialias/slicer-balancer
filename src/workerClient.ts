/** Calls to one orca-slicer-api worker (THH's docker/orca-slicer-api/server/app.py's wire contract). */
import WebSocket from "ws";

export type WorkerEvent = Record<string, unknown> & { stage?: unknown };

export class TransportError extends Error {}

export async function submit(
  url: string,
  body: Buffer,
  contentType: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ kind: "accepted"; jobId: string } | { kind: "refused"; status: number; message: string }> {
  let res: Response;
  try {
    res = await fetch(`${url}/slice`, {
      method: "POST",
      body: new Uint8Array(body),
      headers: { "content-type": contentType },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (e) {
    throw new TransportError(`submit: ${(e as Error).message}`);
  }
  const text = await res.text().catch(() => "");
  if (res.status === 202 || res.status === 200) {
    let jobId = "";
    try {
      jobId = String((JSON.parse(text) as { jobId?: unknown }).jobId ?? "");
    } catch {
      /* fallthrough */
    }
    if (!jobId) throw new TransportError("submit: worker accepted but returned no jobId");
    return { kind: "accepted", jobId };
  }
  if (res.status >= 500) throw new TransportError(`submit: HTTP ${res.status}`);
  let message = "";
  try {
    message = String((JSON.parse(text) as { message?: unknown }).message ?? "");
  } catch {
    message = text.slice(0, 300);
  }
  return { kind: "refused", status: res.status, message };
}

export async function status(
  url: string,
  wid: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ kind: "gone" } | { kind: "snapshot"; snap: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(`${url}/slice/${wid}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
  } catch (e) {
    throw new TransportError(`status: ${(e as Error).message}`);
  }
  if (res.status === 404) return { kind: "gone" };
  if (!res.ok) throw new TransportError(`status: HTTP ${res.status}`);
  try {
    return { kind: "snapshot", snap: (await res.json()) as Record<string, unknown> };
  } catch (e) {
    throw new TransportError(`status: ${(e as Error).message}`);
  }
}

export async function downloadResult(
  url: string,
  wid: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ data: Buffer; contentType: string | null; disposition: string | null }> {
  try {
    const res = await fetch(`${url}/slice/${wid}/result`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length === 0) throw new Error("empty body");
    return { data, contentType: res.headers.get("content-type"), disposition: res.headers.get("content-disposition") };
  } catch (e) {
    throw new TransportError(`result: ${(e as Error).message}`);
  }
}

/** Best effort: free the job on the worker (also cancels a running slice there). */
export async function remove(url: string, wid: string, timeoutMs = 5_000): Promise<void> {
  try {
    await fetch(`${url}/slice/${wid}`, { method: "DELETE", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    /* best effort */
  }
}

export type FollowOutcome =
  | { kind: "terminal"; ev: WorkerEvent }
  | { kind: "gone" }
  | { kind: "dropped"; reason: string };

/**
 * One connection to `WS /slice/{wid}/events`. Every non-terminal event is handed to `onEvent`
 * with its index in the worker's history (the worker replays from the start on every connect).
 * Resolves on the terminal event, on the worker's "unknown job" answer (gone), or on a drop: a
 * close/error before the terminal, or no pong within one ping interval (a silent Wi-Fi loss).
 */
export function follow(
  url: string,
  wid: string,
  opts: { openTimeoutMs: number; pingMs: number; signal: AbortSignal },
  onEvent: (index: number, ev: WorkerEvent) => void,
): Promise<FollowOutcome> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/slice/${wid}/events`, {
      handshakeTimeout: opts.openTimeoutMs,
    });
    let index = 0;
    let settled = false;
    let alive = true;
    const finish = (o: FollowOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(pinger);
      opts.signal.removeEventListener("abort", onAbort);
      ws.removeAllListeners();
      ws.on("error", () => {});
      ws.terminate();
      resolve(o);
    };
    const onAbort = () => finish({ kind: "dropped", reason: "aborted" });
    opts.signal.addEventListener("abort", onAbort);
    const pinger = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!alive) return finish({ kind: "dropped", reason: "no pong" });
      alive = false;
      ws.ping();
    }, opts.pingMs);
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("message", (raw) => {
      let ev: WorkerEvent;
      try {
        ev = JSON.parse(raw.toString()) as WorkerEvent;
      } catch {
        return finish({ kind: "dropped", reason: "unparseable event" });
      }
      const i = index++;
      if (ev.stage === "done") return finish({ kind: "terminal", ev });
      if (ev.stage === "failed") {
        // The worker's answer for a job id it doesn't hold (restarted / reaped): no diagnostic.
        if (i === 0 && ev.error === "unknown job" && !("diagnostic" in ev)) return finish({ kind: "gone" });
        return finish({ kind: "terminal", ev });
      }
      onEvent(i, ev);
    });
    ws.on("close", () => finish({ kind: "dropped", reason: "closed before terminal" }));
    ws.on("error", (e) => finish({ kind: "dropped", reason: e.message }));
  });
}
