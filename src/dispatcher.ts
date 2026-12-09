/**
 * The job runner: queue → pick a worker → submit → relay events → download → done, with the
 * failover rules of the plan (§3.4) and durable re-attach on boot (§3.5).
 *
 * What the caller sees: its own job id, the dispatcher's `{"stage":"queued"}`, then the worker's
 * `running` events verbatim (the worker's own `queued` is dropped — the caller already has one), and
 * exactly one terminal event. Nothing on the stream names a worker or says "retrying"; after a
 * failover the running events simply restart from "starting slicer".
 *
 * A worker's slot is held for as long as its Orca may still be running. The worker's DELETE
 * (THH's docker/orca-slicer-api/server/app.py) cancels its asyncio task and drops the job record but never
 * kills the Orca subprocess, so a DELETE mid-slice would only orphan a running Orca and lose the
 * record that tells us when it ends. So a caller's cancel answers the caller at once and keeps
 * following the worker's job to its own terminal (result discarded) before freeing the slot; DELETE
 * is sent only once Orca has ended, or at the attempt ceiling (a job that never ends).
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

interface Active {
  worker: WorkerState;
  abort: AbortController;
  ceiling: NodeJS.Timeout;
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
    /** A transport failure: the worker cools down. */
    readonly transport: boolean,
    /** Orca has ended on the worker (so its record may be freed with DELETE). */
    readonly orcaEnded: boolean,
    readonly failure?: Ev,
  ) {
    super(cause);
  }
}

export interface CurrentJob {
  id: string;
  state: "slicing" | "waiting";
  worker: string | null;
  /** Epoch ms: when its current attempt started (slicing) or when it arrived (waiting). */
  since: number;
  attempt: number;
}

export class Dispatcher {
  private queue: Waiting[] = [];
  private active = new Map<string, Active>();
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

  /** Shutdown: stop following (closing every worker socket); rows stay for the next boot. */
  stop(): void {
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    if (this.reaper) clearInterval(this.reaper);
    for (const a of this.active.values()) {
      clearTimeout(a.ceiling);
      a.abort.abort();
    }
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

  /** Jobs not on a worker: new ones, and re-runs after a lost worker. */
  waitingCount(): number {
    return this.queue.length;
  }

  /** What is slicing now (on which worker, since when) and what waits (since it arrived), oldest
   * first: GET /workers, for the status page. */
  currentJobs(): CurrentJob[] {
    const out: CurrentJob[] = [];
    for (const id of this.active.keys()) {
      const job = this.store.getJob(id);
      if (!job) continue;
      out.push({ id, state: "slicing", worker: job.worker, since: job.attemptStartedAt ?? job.createdAt, attempt: job.attempt });
    }
    for (const q of this.queue) {
      const job = this.store.getJob(q.id);
      if (!job) continue;
      out.push({ id: q.id, state: "waiting", worker: null, since: job.createdAt, attempt: job.attempt });
    }
    return out;
  }

  /** DELETE /slice/{id}: gone for the caller at once. A job on a worker is followed to the
   * worker's own terminal (no DELETE there: Orca would keep running, orphaned) and dropped then. */
  cancel(id: string): void {
    const job = this.store.getJob(id);
    if (!job || job.cancelledAt != null) return;
    if (this.active.has(id)) {
      this.store.updateJob(id, { cancelledAt: this.now() });
      log("cancelled", { job: id, worker: job.worker ?? undefined, note: "held until the worker's slice ends" });
      return;
    }
    this.queue = this.queue.filter((q) => q.id !== id);
    this.store.deleteJob(id);
  }

  /** Drop terminal jobs past their TTL (also run lazily on each request, like the worker), and as a
   * safety net any unfinished job older than ceiling + budget + TTL and any body dir with no row. */
  reap(): void {
    const now = this.now();
    for (const id of this.store.expiredJobIds(now, this.config.jobTtlMs)) this.store.deleteJob(id);
    const staleBefore = now - (this.config.attemptCeilingMs + this.config.jobBudgetMs + this.config.jobTtlMs);
    for (const id of this.store.staleJobIds(staleBefore)) {
      if (this.active.has(id)) continue; // the ceiling ends those
      log("reaped stale job", { job: id });
      this.queue = this.queue.filter((q) => q.id !== id);
      this.store.deleteJob(id);
    }
    for (const dir of this.store.orphanDirs(now - this.config.jobTtlMs)) fs.rmSync(dir, { recursive: true, force: true });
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
      if (job.cancelledAt != null) {
        // Cancelled, and we never heard a worker job id: nothing left to follow.
        this.store.deleteJob(job.id);
        continue;
      }
      if (job.worker) {
        // Died between choosing a worker and hearing its job id: the worker may never have got it,
        // so it is not counted as tried.
        this.store.updateJob(job.id, {
          tried: job.tried.filter((n) => n !== job.worker),
          attempt: Math.max(0, job.attempt - 1),
          worker: null,
          attemptStartedAt: null,
        });
      }
      log("requeue", { job: job.id });
      const again = this.store.getJob(job.id)!;
      this.queue.push(again.attempt > 0 ? { id: job.id, cause: "dispatcher restart" } : { id: job.id });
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
      const candidates = untried.filter(feasible);
      // A retry waits only for an untried worker that is up but busy (or not polled yet, after a
      // boot); when every candidate is known to be down it fails now rather than at the budget.
      const allDown = candidates.every((w) => w.lastPollAt != null && !w.up);
      if (elapsed >= this.config.jobBudgetMs || candidates.length === 0 || (isRetry && allDown)) {
        this.finishFailed(
          job,
          q.failure ??
            dispatchFailure(
              isRetry
                ? `slice could not be finished within the ${this.config.jobBudgetMs / 1000}s budget after a slicer worker was lost (${q.cause ?? "unknown cause"})`
                : `no slicer worker became free within the ${this.config.jobBudgetMs / 1000}s budget`,
            ),
        );
        continue;
      }
      const w = this.pool.pick((w) => candidates.includes(w));
      if (!w) {
        still.push(q);
        // Re-check when the budget (or the retry window) would run out, so the failure is prompt.
        const deadline = isRetry
          ? job.createdAt + this.config.jobBudgetMs - Math.min(...candidates.map((u) => this.estimateMs(u)))
          : job.createdAt + this.config.jobBudgetMs;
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
        attemptStartedAt: now,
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
    const job = this.store.getJob(id)!;
    if (job.attemptStartedAt == null) this.store.updateJob(id, { attemptStartedAt: this.now() });
    const startedAt = job.attemptStartedAt ?? this.now();
    const ceiling = setTimeout(
      () => this.hitCeiling(id, w),
      Math.max(0, startedAt + this.config.attemptCeilingMs - this.now()),
    );
    this.active.set(id, { worker: w, abort, ceiling });
    void this.runAttempt(id, w, abort.signal, resumed).catch((e) => {
      // A bug, not a worker failure: never leave the caller without a terminal event.
      log("attempt crashed", { job: id, error: (e as Error).stack ?? String(e) });
      if (!abort.signal.aborted)
        this.endAttempt(id, w, "crash", 0, (j) =>
          this.finishOrDrop(j, dispatchFailure(`slice dispatcher error: ${(e as Error).message}`)),
        );
    });
  }

  /** The attempt has run past SLICER_ATTEMPT_CEILING_S: give it up for good. */
  private hitCeiling(id: string, w: WorkerState): void {
    const a = this.active.get(id);
    if (!a) return;
    a.abort.abort();
    const job = this.store.getJob(id);
    const runningMs = job?.attemptStartedAt != null ? this.now() - job.attemptStartedAt : null;
    log("ATTEMPT CEILING: giving up a slice that never ended", {
      job: id,
      worker: w.cfg.name,
      worker_job: job?.workerJobId ?? undefined,
      attempt: job?.attempt,
      running_ms: runningMs ?? undefined,
      ceiling_s: this.config.attemptCeilingMs / 1000,
      note: "Orca may still be running on that worker",
    });
    // Best effort: the worker drops its record (its Orca may live on; nothing here can kill it).
    if (job?.workerJobId) void wc.remove(w.cfg.url, job.workerJobId);
    this.endAttempt(id, w, "ceiling", 0, (j) =>
      this.finishOrDrop(
        j,
        dispatchFailure(`slice ran past the ${this.config.attemptCeilingMs / 1000}s ceiling on a slicer worker and was given up`),
      ),
    );
  }

  private async runAttempt(id: string, w: WorkerState, signal: AbortSignal, resumed: boolean): Promise<void> {
    const job0 = this.store.getJob(id);
    if (!job0) return;
    const c = this.config;
    let wid = job0.workerJobId;
    try {
      // 1) Submit (skipped on a re-attach: the worker already has the job). A cancel arriving
      //    during the submit is honoured after it: the job is followed like any other.
      if (!resumed || !wid) {
        const body = fs.readFileSync(this.store.requestPath(id));
        let r: Awaited<ReturnType<typeof wc.submit>>;
        try {
          r = await wc.submit(w.cfg.url, body, job0.contentType, c.submitTimeoutMs, signal);
        } catch (e) {
          if (signal.aborted) return;
          throw new Failover((e as Error).message, true, false);
        }
        if (signal.aborted) return;
        if (r.kind === "refused") {
          // A 4xx is the worker judging the request itself: the other rung would say the same.
          const msg = `slice failed (HTTP ${r.status})${r.message ? `: ${r.message}` : ""}`;
          return this.endAttempt(id, w, `refused(${r.status})`, 0, (job) =>
            this.finishOrDrop(job, { stage: "failed", error: msg, diagnostic: { component: "slicer", detail: msg }, report: null }),
          );
        }
        wid = r.jobId;
        this.store.updateJob(id, { workerJobId: wid, workerEventsSeen: 0 });
      }

      // 2) Follow the worker's events to its terminal.
      const terminal = await this.followToTerminal(id, w, wid, signal);
      if (signal.aborted) return;
      // Orca has ended on the worker: its record may go now.
      if (terminal.stage === "failed") {
        if (isInfraDeath(terminal) && !this.isCancelled(id))
          throw new Failover(`worker slice died: ${String(terminal.error ?? "")}`.slice(0, 200), false, true, terminal);
        void wc.remove(w.cfg.url, wid);
        return this.endAttempt(id, w, "failed(slicer)", 0, (job) => this.finishOrDrop(job, terminal));
      }
      if (this.isCancelled(id)) {
        void wc.remove(w.cfg.url, wid);
        return this.endAttempt(id, w, "cancelled", 0, (job) => this.finishOrDrop(job, terminal));
      }

      // 3) done: take our own copy of the artifact BEFORE telling the caller.
      let dl: Awaited<ReturnType<typeof wc.downloadResult>>;
      try {
        dl = await wc.downloadResult(w.cfg.url, wid, c.resultTimeoutMs, signal);
      } catch (e) {
        if (signal.aborted) return;
        throw new Failover((e as Error).message, true, true);
      }
      if (signal.aborted) return;
      void wc.remove(w.cfg.url, wid);
      if (this.isCancelled(id)) return this.endAttempt(id, w, "cancelled", dl.data.length, (job) => this.finishOrDrop(job, terminal));
      fs.writeFileSync(this.store.resultPath(id), dl.data);
      return this.endAttempt(id, w, "done", dl.data.length, (job) => {
        this.store.updateJob(id, {
          status: "done",
          report: (terminal.report ?? null) as unknown,
          resultContentType: dl.contentType,
          resultDisposition: dl.disposition,
          bytesOut: dl.data.length,
          finishedAt: this.now(),
        });
        this.store.appendEvent(id, terminal);
        this.store.dropRequest(id);
        this.logTerminal(job, "done", dl.data.length);
      });
    } catch (e) {
      if (signal.aborted) return;
      if (!(e instanceof Failover)) throw e;
      if (e.transport) this.pool.cooldown(w, e.cause);
      // Free the worker's record only when its Orca has ended. On a lost stream or worker its Orca
      // may still be running: DELETE would orphan it, so the record is left to the worker's own
      // 15-min TTL. Its slot here is freed anyway — we can no longer see when that Orca ends — and
      // the 60 s transport cooldown keeps new work off the worker meanwhile.
      if (e.orcaEnded && wid) void wc.remove(w.cfg.url, wid);
      this.endAttempt(id, w, `failover(${e.cause})`, 0, (job) => {
        if (job.cancelledAt != null) return this.store.deleteJob(id);
        this.store.updateJob(id, { worker: null, workerJobId: null, workerEventsSeen: 0, attemptStartedAt: null });
        this.queue.push({ id, from: w.cfg.name, cause: e.cause, failure: e.failure });
      });
      this.pump();
    }
  }

  private isCancelled(id: string): boolean {
    return this.store.getJob(id)?.cancelledAt != null;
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
        if (out.kind === "gone") throw new Failover("worker lost the job", false, true);
        lastDrop = out.reason;
        log("worker stream dropped", { job: id, worker: w.cfg.name, attempt: attempt + 1, reason: out.reason });
      }
      let st: Awaited<ReturnType<typeof wc.status>>;
      try {
        st = await wc.status(w.cfg.url, wid, c.statusTimeoutMs, signal);
      } catch (e) {
        if (signal.aborted) return {};
        throw new Failover(`event stream lost (${lastDrop}) and ${(e as Error).message}`, true, false);
      }
      if (st.kind === "gone") throw new Failover("worker lost the job", false, true);
      const s = st.snap;
      if (s.status === "done") return { stage: "done", report: s.report ?? null };
      if (s.status === "failed")
        return { stage: "failed", error: s.error ?? null, diagnostic: s.diagnostic ?? null, report: s.report ?? null };
      if (round >= 3) throw new Failover(`event stream keeps dropping (${lastDrop}) while the job is ${String(s.status)}`, true, false);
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
    if (ev.stage === "queued" || job.cancelledAt != null) return; // the caller already has its own queued
    if (job.status === "queued") this.store.updateJob(id, { status: "running" });
    if (ev.stage === "running") this.store.updateJob(id, { stage: "running" });
    this.store.appendEvent(id, ev);
  }

  /** Close the bookkeeping of one attempt (slices row, capacity), then run `then` (the terminal
   * write, or the requeue). Times come from the persisted attempt start, so an attempt that was
   * re-attached after a restart still records its whole length (the retry estimate learns from it). */
  private endAttempt(id: string, w: WorkerState, outcome: string, bytesOut: number, then: (job: JobRow) => void): void {
    const a = this.active.get(id);
    if (a) clearTimeout(a.ceiling);
    this.active.delete(id);
    const job = this.store.getJob(id);
    if (job) {
      const startedAt = job.attemptStartedAt ?? this.now();
      this.store.recordSlice({
        at: this.now(),
        job: id,
        worker: w.cfg.name,
        attempt: job.attempt,
        queuedMs: startedAt - job.createdAt,
        sliceMs: this.now() - startedAt,
        bytesIn: job.bytesIn,
        bytesOut,
        outcome,
      });
      then(job);
    }
    this.pool.release(w);
  }

  /** A terminal for the caller — or, if the caller cancelled, the job simply goes. */
  private finishOrDrop(job: JobRow, ev: Ev): void {
    if (job.cancelledAt != null) {
      this.logTerminal(job, "cancelled", 0);
      this.store.deleteJob(job.id);
      return;
    }
    if (ev.stage === "done") return; // only reached for a cancelled job
    this.finishFailed(job, ev);
  }

  private finishFailed(job: JobRow, ev: Ev): void {
    this.store.updateJob(job.id, {
      status: "failed",
      error: (ev.error as string | null) ?? null,
      diagnostic: (ev.diagnostic ?? null) as unknown,
      report: (ev.report ?? null) as unknown,
      finishedAt: this.now(),
    });
    this.store.appendEvent(job.id, ev);
    this.store.dropRequest(job.id);
    const diag = (ev.diagnostic ?? {}) as Record<string, unknown>;
    this.logTerminal(job, `failed(${String(diag.component ?? "?")})`, 0);
  }

  private logTerminal(job: JobRow, outcome: string, outBytes: number): void {
    const now = this.now();
    const started = job.attemptStartedAt;
    log("slice done", {
      job: job.id,
      worker: job.worker ?? "-",
      attempt: job.attempt,
      queued_ms: started != null ? started - job.createdAt : now - job.createdAt,
      slice_ms: started != null ? now - started : 0,
      in_bytes: job.bytesIn,
      out_bytes: outBytes,
      outcome,
    });
  }
}
