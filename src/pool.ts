/**
 * The worker ladder: health polling, in-flight bookkeeping, cooldown, and selection.
 *
 * up        = the last /health poll answered {ok:true} (within the poll timeout), and — only when the
 *             worker reports an orcaVersion and SLICER_EXPECTED_ORCA_VERSION is set — they agree.
 *             An absent version is not a disqualifier. An up worker goes down only after
 *             SLICER_HEALTH_FAILURES failed polls in a row; a version mismatch takes it out at once.
 * accepting = up && inFlight < capacity && now >= cooldownUntil.
 */
import type { Config, WorkerConfig } from "./config";
import { log } from "./log";

export interface WorkerState {
  cfg: WorkerConfig;
  up: boolean;
  /** Why it is not up (logged on change; shown in GET /workers). */
  reason: string | null;
  orcaVersion: string | null;
  inFlight: number;
  cooldownUntil: number;
  lastPollAt: number | null;
  /** Consecutive failed polls; an up worker goes down at config.healthFailures (default 2: one slow
   * answer from a busy machine is not an outage — a failed submit already cools a worker down). */
  failures: number;
}

export class Pool {
  readonly workers: WorkerState[];
  private timer: NodeJS.Timeout | null = null;
  private changeListeners = new Set<() => void>();
  private cooldownTimers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly config: Config,
    private readonly now: () => number = Date.now,
  ) {
    this.workers = config.workers.map((cfg) => ({
      cfg,
      up: false,
      reason: "not polled yet",
      orcaVersion: null,
      inFlight: 0,
      cooldownUntil: 0,
      lastPollAt: null,
      failures: 0,
    }));
  }

  get(name: string): WorkerState | undefined {
    return this.workers.find((w) => w.cfg.name === name);
  }

  /** Called whenever capacity may have appeared (poll, release, cooldown expiry). */
  onChange(fn: () => void): void {
    this.changeListeners.add(fn);
  }
  private changed(): void {
    for (const fn of this.changeListeners) fn();
  }

  start(): void {
    void this.pollAll();
    this.timer = setInterval(() => void this.pollAll(), this.config.healthIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.cooldownTimers) clearTimeout(t);
    this.cooldownTimers.clear();
  }

  async pollAll(): Promise<void> {
    await Promise.all(this.workers.map((w) => this.poll(w)));
    this.changed();
  }

  private async poll(w: WorkerState): Promise<void> {
    let up = false;
    let reason: string | null = null;
    let version: string | null = w.orcaVersion;
    let mismatch = false;
    try {
      const res = await fetch(`${w.cfg.url}/health`, { signal: AbortSignal.timeout(this.config.healthTimeoutMs) });
      const doc = (await res.json()) as { ok?: unknown; orcaVersion?: unknown };
      version = typeof doc.orcaVersion === "string" && doc.orcaVersion ? doc.orcaVersion : null;
      if (!res.ok || doc.ok !== true) reason = `health answered ${res.status} ok=${String(doc.ok)}`;
      else if (version && this.config.expectedOrcaVersion && version !== this.config.expectedOrcaVersion) {
        reason = `orcaVersion ${version} != expected ${this.config.expectedOrcaVersion}`;
        mismatch = true; // a definite answer, not a blip: out at once
      } else up = true;
    } catch (e) {
      reason = `health unreachable: ${(e as Error).message}`;
    }
    if (up) w.failures = 0;
    else if (!mismatch) {
      w.failures += 1;
      // An up worker stays up (noted in its reason) until healthFailures polls in a row have failed.
      if (w.up && w.failures < this.config.healthFailures) {
        up = true;
        reason = `${w.failures} failed poll${w.failures === 1 ? "" : "s"}: ${reason}`;
      }
    }
    if (up !== w.up || reason !== w.reason) {
      log(up ? "worker up" : "worker down", { worker: w.cfg.name, reason: reason ?? undefined, orca: version ?? undefined });
    }
    w.up = up;
    w.reason = reason;
    w.orcaVersion = version;
    w.lastPollAt = this.now();
  }

  accepting(w: WorkerState): boolean {
    return w.up && w.inFlight < w.cfg.capacity && this.now() >= w.cooldownUntil;
  }

  /** First accepting worker in ladder order that passes `allow`. */
  pick(allow: (w: WorkerState) => boolean): WorkerState | null {
    return this.workers.find((w) => this.accepting(w) && allow(w)) ?? null;
  }

  /** Up workers in ladder order (profile relay ignores capacity). */
  upWorkers(): WorkerState[] {
    return this.workers.filter((w) => w.up);
  }

  acquire(w: WorkerState): void {
    w.inFlight += 1;
  }

  release(w: WorkerState): void {
    w.inFlight = Math.max(0, w.inFlight - 1);
    this.changed();
  }

  /** A transport failure: no new work for cooldownMs (health polls continue). */
  cooldown(w: WorkerState, cause: string): void {
    w.cooldownUntil = this.now() + this.config.cooldownMs;
    log("worker cooldown", { worker: w.cfg.name, cause, ms: this.config.cooldownMs });
    const t = setTimeout(() => {
      this.cooldownTimers.delete(t);
      this.changed();
    }, this.config.cooldownMs + 5);
    this.cooldownTimers.add(t);
  }

  /** The version every up worker agrees on, else null (also null when none reports one). */
  agreedOrcaVersion(): string | null {
    const up = this.upWorkers();
    if (up.length === 0) return null;
    const v = up[0].orcaVersion;
    return v && up.every((w) => w.orcaVersion === v) ? v : null;
  }
}
