/**
 * The job runner: queue → pick a worker → submit → relay events → download → done, with the
 * failover rules of the plan (§3.4) and durable re-attach on boot (§3.5).
 *
 * What the caller sees: its own job id, the dispatcher's `{"stage":"queued"}`, then the worker's
 * `running` events verbatim (the worker's own `queued` is dropped — the caller already has one), and
 * exactly one terminal event. Nothing on the stream names a worker or says "retrying"; after a
 * failover the running events simply restart from "starting slicer".
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { Config } from "./config";
import { log } from "./log";
import type { Pool, WorkerState } from "./pool";
import type { JobRow, Store } from "./store";
import * as wc from "./workerClient";

type Ev = Record<string, unknown>;

interface Waiting {
  id: string;
  /** Set when this is a retry: the rung it leaves, why, and what to emit if no retry is possible. */
  from?: string;
  cause?: string;
  failure?: Ev;
}

/** Infrastructure deaths are retried; every other `failed` terminal is the slicer's verdict. */
export function isInfraDeath(ev: Ev): boolean {
  const d = (ev.diagnostic ?? {}) as Record<string, unknown>;
  const code = d.exitCode;
  if (code === 137 || code === -9 || code === 143) return true;
  return /Killed|out of memory/i.test(String(d.detail ?? ""));
}

function dispatchFailure(error: string): Ev {
  return { stage: "failed", error, diagnostic: { component: "dispatch", detail: error }, report: null };
}

class Failover extends Error {
  constructor(
    readonly cause: string,
    readonly transport: boolean,
    readonly failure?: Ev,
  ) {
    super(cause);
  }
}

export class Dispatcher {
  private queue: Waiting[] = [];
  private active = new Map<string, { worker: WorkerState; abort: AbortController }>();
  private pumpTimer: NodeJS.Timeout | null = null;
  private reaper: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: Store,
    private readonly pool: Pool,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {
    pool.onChange(() => this.pump());
  }

  start(): void {
    this.recover();
    this.reaper = setInterval(() => this.reap(), 60_000);
  }

  stop(): void {
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    if (this.reaper) clearInterval(this.reaper);
    for (const a of this.active.values()) a.abort.abort();
    this.active.clear();
  }

  // ------------------------------------------------------------------ caller-facing operations

  submit(body: Buffer, contentType: string): string {
    this.reap();
    const id = crypto.randomUUID().replace(/-/g, "");
    this.store.createJob(id, body, contentType, this.now());
    this.store.appendEvent(id, { stage: "queued" });
    this.queue.push({ id });
    setImmediate(() => this.pump());
    return id;
  }

  /** DELETE /slice/{id}: cancel on the worker, drop locally. */
  cancel(id: string): void {
    const a = this.active.get(id);
    const job = this.store.getJob(id);
    if (a) {
      a.abort.abort();
      this.active.delete(id);
      if (job?.workerJobId) void wc.remove(a.worker.cfg.url, job.workerJobId);
      this.pool.release(a.worker);
    }
    this.queue = this.queue.filter((q) => q.id !== id);
    if (job) this.store.deleteJob(id);
  }

  /** Drop terminal jobs past their TTL (also run lazily on each request, like the worker). */
  reap(): void {
    for (const id of this.store.expiredJobIds(this.now(), this.config.jobTtlMs)) this.store.deleteJob(id);
  }

  // ------------------------------------------------------------------ boot re-attach (§3.5)

  private recover(): void {
    for (const job of this.store.nonTerminalJobs()) {
      const w = job.worker ? this.pool.get(job.worker) : undefined;
      if (w && job.workerJobId) {
        log("reattach", { job: job.id, worker: w.cfg.name, attempt: job.attempt });
        this.pool.acquire(w);
        this.launch(job.id, w, true);
        continue;
      }
      if (job.worker) {
        // Died between choosing a worker and hearing its job id: the worker may never have got it,
        // so it is not counted as tried.
        this.store.updateJob(job.id, {
          tried: job.tried.filter((n) => n !== job.worker),
          attempt: Math.max(0, job.attempt - 1),
          worker: null,
        });
      }
      log("requeue", { job: job.id });
      this.queue.push(job.attempt > 0 ? { id: job.id, cause: "dispatcher restart" } : { id: job.id });
    }
    this.pump();
  }

  // ------------------------------------------------------------------ queue

  /** Estimated slice time on a worker: its shortest finished slice, else the default. */
  private estimateMs(w: WorkerState): number {
    return this.store.minSliceMs(w.cfg.name) ?? this.config.defaultSliceEstimateMs;
  }

  pump(): void {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    const now = this.now();
    const still: Waiting[] = [];
    let nextCheck = Infinity;
    const pending = this.queue;
    this.queue = [];
    for (const q of pending) {
      const job = this.store.getJob(q.id);
      if (!job || (job.status !== "queued" && job.status !== "running")) continue;
      const elapsed = now - job.createdAt;
      const isRetry = job.attempt > 0;
      const untried = this.pool.workers.filter((w) => !job.tried.includes(w.cfg.name));
      // A retry only goes where it can still finish inside the budget (else fail now, promptly).
      const feasible = (w: WorkerState) => !isRetry || elapsed + this.estimateMs(w) < this.config.jobBudgetMs;
      if (elapsed >= this.config.jobBudgetMs || untried.length === 0 || !untried.some(feasible)) {
        this.finishFailed(
          job,
          q.failure ??
            dispatchFailure(
              isRetry
                ? `slice could not be finished within the ${this.config.jobBudgetMs / 1000}s budget after a slicer worker was lost (${q.cause ?? "unknown cause"})`
                : `no slicer worker became free within the ${this.config.jobBudgetMs / 1000}s budget`,
            ),
          null,
        );
        continue;
      }
      const w = this.pool.pick((w) => untried.includes(w) && feasible(w));
      if (!w) {
        still.push(q);
        // Re-check when the budget (or the retry window) would run out, so the failure is prompt.
        const deadline = isRetry
          ? createdPlus(job, this.config.jobBudgetMs - Math.min(...untried.map((u) => this.estimateMs(u))))
          : createdPlus(job, this.config.jobBudgetMs);
        nextCheck = Math.min(nextCheck, deadline);
        continue;
      }
      if (q.from) log("failover", { job: job.id, from: q.from, to: w.cfg.name, cause: q.cause });
      this.pool.acquire(w);
      this.store.updateJob(job.id, {
        worker: w.cfg.name,
        workerJobId: null,
        workerEventsSeen: 0,
        attempt: job.attempt + 1,
        tried: [...job.tried, w.cfg.name],
      });
      this.launch(job.id, w, false);
    }
    this.queue = [...still, ...this.queue]; // anything queued while we looped goes behind
    if (nextCheck !== Infinity) {
      this.pumpTimer = setTimeout(() => this.pump(), Math.max(0, nextCheck - this.now()) + 5);
    }
  }

  // ------------------------------------------------------------------ one attempt

  private launch(id: string, w: WorkerState, resumed: boolean): void {
    const abort = new AbortController();
    this.active.set(id, { worker: w, abort });
    void this.runAttempt(id, w, abort.signal, resumed).catch((e) => {
      // A bug, not a worker failure: never leave the caller without a terminal event.
      log("attempt crashed", { job: id, error: (e as Error).stack ?? String(e) });
      const job = this.store.getJob(id);
      if (job && !abort.signal.aborted)
        this.endAttempt(id, w, "crash", { startedAt: this.now(), queuedMs: 0 }, (j) =>
          this.finishFailed(j, dispatchFailure(`slice dispatcher error: ${(e as Error).message}`), null),
        );
    });
  }

  private async runAttempt(id: string, w: WorkerState, signal: AbortSignal, resumed: boolean): Promise<void> {
    const job0 = this.store.getJob(id);
    if (!job0) return;
    const startedAt = this.now();
    const queuedMs = startedAt - job0.createdAt;
    const c = this.config;
    try {
      // 1) Submit (skipped on a re-attach: the worker already has the job).
      let wid = job0.workerJobId;
      if (!resumed || !wid) {
        const body = fs.readFileSync(this.store.requestPath(id));
        let r: Awaited<ReturnType<typeof wc.submit>>;
        try {
          r = await wc.submit(w.cfg.url, body, job0.contentType, c.submitTimeoutMs, signal);
        } catch (e) {
          if (signal.aborted) return;
          throw new Failover((e as Error).message, true);
        }
        if (signal.aborted) return;
        if (r.kind === "refused") {
          // A 4xx is the worker judging the request itself: the other rung would say the same.
          const msg = `slice failed (HTTP ${r.status})${r.message ? `: ${r.message}` : ""}`;
          return this.endAttempt(id, w, `refused(${r.status})`, { startedAt, queuedMs }, (job) =>
            this.finishFailed(job, { stage: "failed", error: msg, diagnostic: { component: "slicer", detail: msg }, report: null }, startedAt),
          );
        }
        wid = r.jobId;
        this.store.updateJob(id, { workerJobId: wid, workerEventsSeen: 0 });
      }

      // 2) Follow the worker's events to its terminal.
      const terminal = await this.followToTerminal(id, w, wid, signal);
      if (signal.aborted) return;

      if (terminal.stage === "failed") {
        if (isInfraDeath(terminal)) throw new Failover(`worker slice died: ${String(terminal.error ?? "")}`.slice(0, 200), false, terminal);
        void wc.remove(w.cfg.url, wid);
        return this.endAttempt(id, w, "failed(slicer)", { startedAt, queuedMs }, (job) =>
          this.finishFailed(job, terminal, startedAt),
        );
      }

      // 3) done: take our own copy of the artifact BEFORE telling the caller.
      let dl: Awaited<ReturnType<typeof wc.downloadResult>>;
      try {
        dl = await wc.downloadResult(w.cfg.url, wid, c.resultTimeoutMs, signal);
      } catch (e) {
        if (signal.aborted) return;
        throw new Failover((e as Error).message, true);
      }
      if (signal.aborted) return;
      fs.writeFileSync(this.store.resultPath(id), dl.data);
      void wc.remove(w.cfg.url, wid);
      const sliceMs = this.now() - startedAt;
      return this.endAttempt(id, w, "done", { startedAt, queuedMs, bytesOut: dl.data.length }, (job) => {
        this.store.updateJob(id, {
          status: "done",
          report: (terminal.report ?? null) as unknown,
          resultContentType: dl.contentType,
          resultDisposition: dl.disposition,
          bytesOut: dl.data.length,
          finishedAt: this.now(),
        });
        this.store.appendEvent(id, terminal);
        this.logTerminal(job, w.cfg.name, queuedMs, sliceMs, dl.data.length, "done");
      });
    } catch (e) {
      if (signal.aborted) return;
      if (!(e instanceof Failover)) throw e;
      const job = this.store.getJob(id);
      if (!job) return;
      if (e.transport) this.pool.cooldown(w, e.cause);
      if (job.workerJobId) void wc.remove(w.cfg.url, job.workerJobId);
      this.endAttempt(id, w, `failover(${e.cause})`, { startedAt, queuedMs }, () => {
        this.store.updateJob(id, { worker: null, workerJobId: null, workerEventsSeen: 0 });
        this.queue.push({ id, from: w.cfg.name, cause: e.cause, failure: e.failure });
      });
      this.pump();
    }
  }

  /** WS with one reconnect, then a status read; a worker that still says running is followed again. */
  private async followToTerminal(id: string, w: WorkerState, wid: string, signal: AbortSignal): Promise<Ev> {
    const c = this.config;
    // A worker whose status says "running" while its stream keeps dropping is looked at again,
    // a few times; past that it is unreachable in practice (half-open Wi-Fi) and the job moves.
    for (let round = 1; ; round++) {
      let lastDrop = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const out = await wc.follow(w.cfg.url, wid, { openTimeoutMs: c.wsOpenTimeoutMs, pingMs: c.wsPingMs, signal }, (i, ev) =>
          this.relay(id, i, ev),
        );
        if (signal.aborted) return {};
        if (out.kind === "terminal") return out.ev;
        if (out.kind === "gone") throw new Failover("worker lost the job", false);
        lastDrop = out.reason;
        log("worker stream dropped", { job: id, worker: w.cfg.name, attempt: attempt + 1, reason: out.reason });
      }
      let st: Awaited<ReturnType<typeof wc.status>>;
      try {
        st = await wc.status(w.cfg.url, wid, c.statusTimeoutMs, signal);
      } catch (e) {
        if (signal.aborted) return {};
        throw new Failover(`event stream lost (${lastDrop}) and ${(e as Error).message}`, true);
      }
      if (st.kind === "gone") throw new Failover("worker lost the job", false);
      const s = st.snap;
      if (s.status === "done") return { stage: "done", report: s.report ?? null };
      if (s.status === "failed")
        return { stage: "failed", error: s.error ?? null, diagnostic: s.diagnostic ?? null, report: s.report ?? null };
      if (round >= 3) throw new Failover(`event stream keeps dropping (${lastDrop}) while the job is ${String(s.status)}`, true);
      // Still queued/running there but the socket won't stay up: look again shortly.
      await new Promise((r) => setTimeout(r, 1_000));
      if (signal.aborted) return {};
    }
  }

  /** Relay one non-terminal worker event, exactly once per attempt (replays are skipped). */
  private relay(id: string, index: number, ev: Ev): void {
    const job = this.store.getJob(id);
    if (!job || index < job.workerEventsSeen) return;
    this.store.updateJob(id, { workerEventsSeen: index + 1 });
    if (ev.stage === "queued") return; // the caller already has the dispatcher's own
    if (job.status === "queued") this.store.updateJob(id, { status: "running" });
    if (ev.stage === "running") this.store.updateJob(id, { stage: "running" });
    this.store.appendEvent(id, ev);
  }

  /** Close the bookkeeping of one attempt (slices row, capacity), then run `then`
   * (the terminal write, or the requeue). */
  private endAttempt(
    id: string,
    w: WorkerState,
    outcome: string,
    t: { startedAt: number; queuedMs: number; bytesOut?: number },
    then: (job: JobRow) => void,
  ): void {
    this.active.delete(id);
    const job = this.store.getJob(id);
    if (job) {
      this.store.recordSlice({
        at: this.now(),
        job: id,
        worker: w.cfg.name,
        attempt: job.attempt,
        queuedMs: t.queuedMs,
        sliceMs: this.now() - t.startedAt,
        bytesIn: job.bytesIn,
        bytesOut: t.bytesOut ?? 0,
        outcome,
      });
      then(job);
    }
    this.pool.release(w);
  }

  private finishFailed(job: JobRow, ev: Ev, startedAt: number | null): void {
    this.store.updateJob(job.id, {
      status: "failed",
      error: (ev.error as string | null) ?? null,
      diagnostic: (ev.diagnostic ?? null) as unknown,
      report: (ev.report ?? null) as unknown,
      finishedAt: this.now(),
    });
    this.store.appendEvent(job.id, ev);
    const diag = (ev.diagnostic ?? {}) as Record<string, unknown>;
    this.logTerminal(
      job,
      job.worker ?? "-",
      0,
      startedAt == null ? 0 : this.now() - startedAt,
      0,
      `failed(${String(diag.component ?? "?")})`,
    );
  }

  private logTerminal(job: JobRow, worker: string, queuedMs: number, sliceMs: number, outBytes: number, outcome: string): void {
    log("slice done", {
      job: job.id,
      worker,
      attempt: this.store.getJob(job.id)?.attempt ?? job.attempt,
      queued_ms: queuedMs,
      slice_ms: sliceMs,
      in_bytes: job.bytesIn,
      out_bytes: outBytes,
      outcome,
    });
  }
}

function createdPlus(job: JobRow, ms: number): number {
  return job.createdAt + ms;
}
