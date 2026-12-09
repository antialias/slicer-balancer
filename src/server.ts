/**
 * HTTP + WS surface: the worker API (docs/worker-api.md), so callers talk to the balancer exactly as
 * they would to one worker, plus GET /workers and the status page (GET /, /page/*).
 */
import fs from "node:fs";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { Config } from "./config";
import type { Dispatcher } from "./dispatcher";
import type { Pool } from "./pool";
import type { Store } from "./store";

const PROFILE_CATEGORIES = new Set(["printers", "presets", "filaments"]);

/** The status page (page/): three fixed files read once at start, served by name only. index.html
 * carries one placeholder, {{subtitle}}, filled from SLICER_PAGE_SUBTITLE. */
const PAGE_DIR = new URL("../page/", import.meta.url);
const PAGE_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/page/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/page/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
};
const PAGE_HEADERS = {
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const DAY_MS = 24 * 3600 * 1000;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

/** The whole body, or null once it passes `limit` bytes (0 = none). An oversized body is still read
 * to its end and thrown away, so the caller gets to read the refusal instead of a broken pipe. */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] | null = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (limit > 0 && size > limit) chunks = null;
      else chunks?.push(c);
    });
    req.on("end", () => resolve(chunks ? Buffer.concat(chunks) : null));
    req.on("error", reject);
  });
}

const MB = 1024 * 1024;

/** The worker answers 400 "Model file is required" when there is no `file` upload; answer the same
 * BEFORE the 202, so a malformed request still fails at submit as it does today. */
export function hasModelFile(body: Buffer, contentType: string): boolean {
  if (!/^multipart\/form-data/i.test(contentType)) return false;
  const head = body.toString("latin1");
  return /content-disposition:[^\r\n]*\bname="file"/i.test(head);
}

export interface DispatchServer {
  server: http.Server;
  /** Cut every caller's event socket (shutdown: server.close() never ends an upgraded socket). */
  terminateClients(): void;
}

export function createServer(config: Config, store: Store, pool: Pool, dispatcher: Dispatcher): DispatchServer {
  /** Uploads still arriving: they hold a place in the waiting line, so a flood can't get past it. */
  let receiving = 0;
  const lineFull = () => config.maxWaiting > 0 && dispatcher.waitingCount() + receiving >= config.maxWaiting;
  // Node reads and discards an unread body after an early answer, so these reach the caller.
  const tooBig = (res: http.ServerResponse) =>
    json(res, 413, {
      message: `model upload is over the slicer's ${config.maxUploadBytes >= MB ? `${Math.round(config.maxUploadBytes / MB)} MB` : `${config.maxUploadBytes} byte`} limit`,
    });
  const busy = (res: http.ServerResponse) => {
    res.setHeader("retry-after", String(config.busyRetryAfterS));
    json(res, 503, {
      message: `slicer busy: ${dispatcher.waitingCount()} jobs already waiting for a slicer (limit ${config.maxWaiting}); try again shortly`,
    });
  };

  const page = new Map(
    Object.entries(PAGE_FILES).map(([route, f]) => {
      let body = fs.readFileSync(new URL(f.file, PAGE_DIR));
      if (f.file === "index.html")
        body = Buffer.from(body.toString("utf8").replace("{{subtitle}}", escapeHtml(config.pageSubtitle)));
      return [route, { type: f.type, body }];
    }),
  );

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, 500, { message: `dispatcher error: ${(e as Error).message}` });
      else res.destroy();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://dispatch");
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";

    if (parts[0] === "slice") {
      if (parts.length === 1 && method === "POST") {
        const declared = Number(req.headers["content-length"]);
        if (config.maxUploadBytes > 0 && declared > config.maxUploadBytes) return tooBig(res);
        if (lineFull()) return busy(res);
        receiving++;
        let body: Buffer | null;
        try {
          body = await readBody(req, config.maxUploadBytes);
        } finally {
          receiving--;
        }
        if (!body) return tooBig(res);
        const ct = req.headers["content-type"] ?? "";
        if (!hasModelFile(body, ct)) return json(res, 400, { message: "Model file is required for slicing" });
        return json(res, 202, { jobId: dispatcher.submit(body, ct) });
      }
      const id = parts[1];
      if (parts.length === 2 && method === "GET") {
        dispatcher.reap();
        const job = store.visibleJob(id);
        if (!job) return json(res, 404, { message: "unknown job" });
        return json(res, 200, {
          status: job.status,
          stage: job.stage,
          report: job.report,
          error: job.error,
          diagnostic: job.diagnostic,
        });
      }
      if (parts.length === 2 && method === "DELETE") {
        dispatcher.reap();
        dispatcher.cancel(id);
        res.writeHead(204).end();
        return;
      }
      if (parts.length === 3 && parts[2] === "result" && method === "GET") {
        dispatcher.reap();
        const job = store.visibleJob(id);
        if (!job) return json(res, 404, { message: "unknown job" });
        if (job.status !== "done") return json(res, 409, { message: `job is ${job.status}, not done` });
        const p = store.resultPath(id);
        const size = fs.statSync(p).size;
        res.writeHead(200, {
          "content-type": job.resultContentType ?? "application/octet-stream",
          "content-length": size,
          ...(job.resultDisposition ? { "content-disposition": job.resultDisposition } : {}),
        });
        fs.createReadStream(p).pipe(res);
        return;
      }
    }

    if (parts[0] === "health" && parts.length === 1 && method === "GET") {
      const up = pool.upWorkers();
      return json(res, 200, {
        ok: up.length > 0,
        orcaVersion: pool.agreedOrcaVersion(),
        workers: pool.workers.map((w) => ({
          name: w.cfg.name,
          up: w.up,
          accepting: pool.accepting(w),
          inFlight: w.inFlight,
          cooldownUntil: w.cooldownUntil > Date.now() ? new Date(w.cooldownUntil).toISOString() : null,
          lastSliceMs: store.lastSliceMs(w.cfg.name),
          orcaVersion: w.orcaVersion,
        })),
      });
    }

    const asset = method === "GET" || method === "HEAD" ? page.get(url.pathname) : undefined;
    if (asset) {
      res.writeHead(200, { "content-type": asset.type, "content-length": asset.body.length, ...PAGE_HEADERS });
      res.end(method === "HEAD" ? undefined : asset.body);
      return;
    }

    if (parts[0] === "workers" && parts.length === 1 && method === "GET") {
      const now = Date.now();
      const iso = (t: number) => new Date(t).toISOString();
      return json(res, 200, {
        at: iso(now),
        ladder: pool.workers.map((w) => w.cfg.name),
        waiting: dispatcher.waitingCount(),
        limits: {
          maxWaiting: config.maxWaiting || null,
          maxUploadBytes: config.maxUploadBytes || null,
          jobBudgetS: config.jobBudgetMs / 1000,
          cooldownS: config.cooldownMs / 1000,
          healthIntervalS: config.healthIntervalMs / 1000,
          attemptCeilingS: config.attemptCeilingMs / 1000,
        },
        jobs: dispatcher.currentJobs().map((j) => ({ ...j, since: iso(j.since) })),
        workers: pool.workers.map((w) => ({
          name: w.cfg.name,
          label: w.cfg.label,
          url: w.cfg.url,
          capacity: Number.isFinite(w.cfg.capacity) ? w.cfg.capacity : null,
          up: w.up,
          reason: w.reason,
          accepting: pool.accepting(w),
          inFlight: w.inFlight,
          cooldownUntil: w.cooldownUntil > Date.now() ? new Date(w.cooldownUntil).toISOString() : null,
          orcaVersion: w.orcaVersion,
          lastPollAt: w.lastPollAt ? new Date(w.lastPollAt).toISOString() : null,
          minSliceMs: store.minSliceMs(w.cfg.name),
          lastSliceMs: store.lastSliceMs(w.cfg.name),
        })),
        slices: store.recentSlices(50).map((s) => ({ ...s, at: iso(s.at) })),
        // The status page's chart: every slice of the last day, as little as it needs.
        lastDay: store
          .slicesSince(now - DAY_MS)
          .map((s) => ({ at: iso(s.at), worker: s.worker, sliceMs: s.sliceMs, outcome: s.outcome })),
      });
    }

    if (parts[0] === "profiles" && (parts.length === 2 || parts.length === 3)) {
      if (method !== "GET") {
        // A write reaches one worker and the libraries drift apart: keep each worker's profiles
        // in step yourself, outside the balancer.
        res.setHeader("allow", "GET");
        return json(res, 405, { message: "profile writes are not accepted by the slicer dispatcher" });
      }
      if (!PROFILE_CATEGORIES.has(parts[1]) && parts.length === 2)
        return json(res, 400, { message: "Invalid or missing category" });
      return relayProfile(url.pathname, res);
    }

    json(res, 404, { detail: "Not Found" });
  }

  /** GET /profiles/... from the up workers in ladder order, then the others (the next one on a
   * transport error). The whole relay stays inside config.profileBudgetMs, under the callers' own
   * timeout: a switched-off machine can hang a connect rather than refuse it, so no try gets all of
   * it. The up workers share the budget less a reserve kept for the down ones (a down mark can be
   * one missed poll), so with one worker off the others get most of the time rather than a share. */
  async function relayProfile(pathname: string, res: http.ServerResponse): Promise<void> {
    const up = pool.upWorkers();
    const down = pool.workers.filter((w) => !up.includes(w));
    const order = [...up, ...down];
    const deadline = Date.now() + config.profileBudgetMs;
    const reserveMs = up.length > 0 && down.length > 0 ? Math.floor(config.profileBudgetMs / 4) : 0;
    for (let i = 0; i < order.length; i++) {
      const w = order[i];
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const isUp = i < up.length;
      const spendable = isUp ? remaining - reserveMs : remaining;
      const left = isUp ? up.length - i : order.length - i;
      const share = Math.max(Math.min(500, remaining), Math.floor(spendable / left));
      try {
        const r = await fetch(`${w.cfg.url}${pathname}`, { signal: AbortSignal.timeout(share) });
        const body = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, {
          "content-type": r.headers.get("content-type") ?? "application/json",
          "content-length": body.length,
        });
        res.end(body);
        return;
      } catch {
        continue;
      }
    }
    json(res, 503, { message: "no slicer worker answered" });
  }

  // ---- WS /slice/{id}/events: the dispatcher's own events, replayed from the start, then live.
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const m = /^\/slice\/([^/]+)\/events$/.exec(new URL(req.url ?? "/", "http://dispatch").pathname);
    if (!m) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => streamEvents(ws, m[1]));
  });

  function streamEvents(ws: WebSocket, id: string): void {
    if (!store.visibleJob(id)) {
      ws.send(JSON.stringify({ stage: "failed", error: "unknown job", report: null }));
      ws.close();
      return;
    }
    let lastSent = -1;
    let closed = false;
    const send = (seq: number, ev: Record<string, unknown>): void => {
      if (closed || seq <= lastSent) return;
      lastSent = seq;
      ws.send(JSON.stringify(ev));
      if (ev.stage === "done" || ev.stage === "failed") {
        closed = true;
        unsubscribe();
        ws.close();
      }
    };
    // Subscribe and read history in the same tick (node:sqlite is synchronous): nothing is missed.
    const unsubscribe = store.subscribe(id, send);
    for (const { seq, ev } of store.events(id)) send(seq, ev);
    ws.on("close", () => {
      closed = true;
      unsubscribe();
    });
    ws.on("error", () => {});
  }

  server.on("close", () => wss.close());
  return {
    server,
    terminateClients() {
      for (const c of wss.clients) c.terminate();
    },
  };
}
