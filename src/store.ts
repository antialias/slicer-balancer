/**
 * The durable job store: SQLite through node:sqlite (no native build) for three tables —
 * `jobs`, `events` (the caller-facing event list, replayed on every WS connect) and `slices`
 * (one row per attempt, for GET /workers and the retry estimate) — plus request/result bodies on
 * disk under <dataDir>/jobs/<id>/. All calls are synchronous; the process is single-threaded, so
 * an event is persisted and fanned out in the same tick.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export type JobStatus = "queued" | "running" | "done" | "failed";

export interface JobRow {
  id: string;
  status: JobStatus;
  stage: string | null;
  report: unknown;
  error: string | null;
  diagnostic: unknown;
  createdAt: number; // epoch ms (wall clock: survives a restart)
  finishedAt: number | null;
  contentType: string;
  bytesIn: number;
  /** The worker running the current attempt, and its job id there (null until accepted). */
  worker: string | null;
  workerJobId: string | null;
  /** Worker events of the current attempt already consumed (skip that many on a replay). */
  workerEventsSeen: number;
  attempt: number;
  tried: string[];
  resultContentType: string | null;
  resultDisposition: string | null;
  bytesOut: number | null;
  /** When the current attempt was handed to its worker (survives a restart: slice times are real). */
  attemptStartedAt: number | null;
  /** The caller cancelled (DELETE) while a worker still runs it: invisible to callers, kept until
   * the worker's own terminal frees the slot. */
  cancelledAt: number | null;
}

export interface SliceRow {
  at: number;
  job: string;
  worker: string;
  attempt: number;
  queuedMs: number;
  sliceMs: number;
  bytesIn: number;
  bytesOut: number;
  outcome: string;
}

interface RawJob {
  id: string;
  status: string;
  stage: string | null;
  report: string | null;
  error: string | null;
  diagnostic: string | null;
  created_at: number;
  finished_at: number | null;
  content_type: string;
  bytes_in: number;
  worker: string | null;
  worker_job_id: string | null;
  worker_events_seen: number;
  attempt: number;
  tried: string;
  result_content_type: string | null;
  result_disposition: string | null;
  bytes_out: number | null;
  attempt_started_at: number | null;
  cancelled_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  stage TEXT,
  report TEXT,
  error TEXT,
  diagnostic TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  content_type TEXT NOT NULL,
  bytes_in INTEGER NOT NULL,
  worker TEXT,
  worker_job_id TEXT,
  worker_events_seen INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  tried TEXT NOT NULL DEFAULT '[]',
  result_content_type TEXT,
  result_disposition TEXT,
  bytes_out INTEGER,
  attempt_started_at INTEGER,
  cancelled_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (job_id, seq)
);
CREATE TABLE IF NOT EXISTS slices (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  job TEXT NOT NULL,
  worker TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  queued_ms INTEGER NOT NULL,
  slice_ms INTEGER NOT NULL,
  bytes_in INTEGER NOT NULL,
  bytes_out INTEGER NOT NULL,
  outcome TEXT NOT NULL
);
`;

const parse = (s: string | null): unknown => (s == null ? null : JSON.parse(s));

function toJob(r: RawJob): JobRow {
  return {
    id: r.id,
    status: r.status as JobStatus,
    stage: r.stage,
    report: parse(r.report),
    error: r.error,
    diagnostic: parse(r.diagnostic),
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    contentType: r.content_type,
    bytesIn: r.bytes_in,
    worker: r.worker,
    workerJobId: r.worker_job_id,
    workerEventsSeen: r.worker_events_seen,
    attempt: r.attempt,
    tried: JSON.parse(r.tried) as string[],
    resultContentType: r.result_content_type,
    resultDisposition: r.result_disposition,
    bytesOut: r.bytes_out,
    attemptStartedAt: r.attempt_started_at,
    cancelledAt: r.cancelled_at,
  };
}

/** Columns a caller may update, mapped from JobRow keys. */
const COLS: Record<string, string> = {
  status: "status",
  stage: "stage",
  report: "report",
  error: "error",
  diagnostic: "diagnostic",
  finishedAt: "finished_at",
  worker: "worker",
  workerJobId: "worker_job_id",
  workerEventsSeen: "worker_events_seen",
  attempt: "attempt",
  tried: "tried",
  resultContentType: "result_content_type",
  resultDisposition: "result_disposition",
  bytesOut: "bytes_out",
  attemptStartedAt: "attempt_started_at",
  cancelledAt: "cancelled_at",
};
const JSON_COLS = new Set(["report", "diagnostic", "tried"]);

export class Store {
  readonly db: DatabaseSync;
  readonly jobsDir: string;
  /** Live listeners per job, fed by appendEvent. */
  private listeners = new Map<string, Set<(seq: number, ev: Record<string, unknown>) => void>>();

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.jobsDir = path.join(dataDir, "jobs");
    fs.mkdirSync(this.jobsDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "dispatch.sqlite"));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  jobDir(id: string): string {
    return path.join(this.jobsDir, id);
  }
  requestPath(id: string): string {
    return path.join(this.jobDir(id), "request.bin");
  }
  resultPath(id: string): string {
    return path.join(this.jobDir(id), "result.bin");
  }

  createJob(id: string, body: Buffer, contentType: string, now: number): void {
    fs.mkdirSync(this.jobDir(id), { recursive: true });
    fs.writeFileSync(this.requestPath(id), body);
    this.db
      .prepare(
        "INSERT INTO jobs (id, status, created_at, content_type, bytes_in) VALUES (?, 'queued', ?, ?, ?)",
      )
      .run(id, now, contentType, body.length);
  }

  getJob(id: string): JobRow | null {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as RawJob | undefined;
    return r ? toJob(r) : null;
  }

  /** The job as callers see it: a cancelled one no longer exists for them. */
  visibleJob(id: string): JobRow | null {
    const j = this.getJob(id);
    return j && j.cancelledAt == null ? j : null;
  }

  nonTerminalJobs(): JobRow[] {
    const rows = this.db
      .prepare("SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created_at")
      .all() as unknown as RawJob[];
    return rows.map(toJob);
  }

  updateJob(id: string, patch: Partial<JobRow>): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COLS[k];
      if (!col) throw new Error(`not an updatable column: ${k}`);
      sets.push(`${col} = ?`);
      vals.push(JSON_COLS.has(k) ? (v == null ? null : JSON.stringify(v)) : (v as string | number | null));
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
  }

  /** A finished job's upload is no longer needed (only its result is served until the TTL). */
  dropRequest(id: string): void {
    fs.rmSync(this.requestPath(id), { force: true });
  }

  deleteJob(id: string): void {
    this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM events WHERE job_id = ?").run(id);
    fs.rmSync(this.jobDir(id), { recursive: true, force: true });
    this.listeners.delete(id);
  }

  /** Unfinished jobs created before `cutoff` (the safety net: normally every one ends long before). */
  staleJobIds(cutoff: number): string[] {
    const rows = this.db
      .prepare("SELECT id FROM jobs WHERE finished_at IS NULL AND created_at < ?")
      .all(cutoff) as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** Body directories with no job row (a crash between writing the body and the insert), older
   * than `cutoff`. */
  orphanDirs(cutoff: number): string[] {
    const out: string[] = [];
    for (const name of fs.readdirSync(this.jobsDir)) {
      if (this.getJob(name)) continue;
      const p = path.join(this.jobsDir, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) out.push(p);
      } catch {
        /* raced away */
      }
    }
    return out;
  }

  /** Terminal jobs finished more than ttlMs ago. */
  expiredJobIds(now: number, ttlMs: number): string[] {
    const rows = this.db
      .prepare("SELECT id FROM jobs WHERE finished_at IS NOT NULL AND finished_at < ?")
      .all(now - ttlMs) as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  // ---- caller-facing events ----

  /** Persist one caller-facing event and fan it out to live listeners. Returns its seq. */
  appendEvent(id: string, ev: Record<string, unknown>): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM events WHERE job_id = ?")
      .get(id) as { next: number };
    const seq = row.next;
    this.db.prepare("INSERT INTO events (job_id, seq, body) VALUES (?, ?, ?)").run(id, seq, JSON.stringify(ev));
    for (const fn of this.listeners.get(id) ?? []) fn(seq, ev);
    return seq;
  }

  events(id: string): { seq: number; ev: Record<string, unknown> }[] {
    const rows = this.db
      .prepare("SELECT seq, body FROM events WHERE job_id = ? ORDER BY seq")
      .all(id) as unknown as { seq: number; body: string }[];
    return rows.map((r) => ({ seq: r.seq, ev: JSON.parse(r.body) as Record<string, unknown> }));
  }

  subscribe(id: string, fn: (seq: number, ev: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  // ---- per-slice log ----

  recordSlice(s: SliceRow): void {
    this.db
      .prepare(
        "INSERT INTO slices (at, job, worker, attempt, queued_ms, slice_ms, bytes_in, bytes_out, outcome) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(s.at, s.job, s.worker, s.attempt, s.queuedMs, s.sliceMs, s.bytesIn, s.bytesOut, s.outcome);
    // Keep the log bounded; GET /workers shows the last 50 and the estimate needs the recent past.
    this.db.prepare("DELETE FROM slices WHERE rowid <= (SELECT MAX(rowid) FROM slices) - 1000").run();
  }

  recentSlices(limit = 50): SliceRow[] {
    const rows = this.db
      .prepare(
        "SELECT at, job, worker, attempt, queued_ms AS queuedMs, slice_ms AS sliceMs, bytes_in AS bytesIn, bytes_out AS bytesOut, outcome FROM slices ORDER BY rowid DESC LIMIT ?",
      )
      .all(limit) as unknown as SliceRow[];
    return rows.map((r) => ({ ...r }));
  }

  /** Slices that ended at or after `since` (epoch ms), newest first: the status page's last day. */
  slicesSince(since: number, limit = 1000): SliceRow[] {
    const rows = this.db
      .prepare(
        "SELECT at, job, worker, attempt, queued_ms AS queuedMs, slice_ms AS sliceMs, bytes_in AS bytesIn, bytes_out AS bytesOut, outcome FROM slices WHERE at >= ? ORDER BY rowid DESC LIMIT ?",
      )
      .all(since, limit) as unknown as SliceRow[];
    return rows.map((r) => ({ ...r }));
  }

  /** Shortest successful slice seen on a worker (ms), or null if it has none. */
  minSliceMs(worker: string): number | null {
    const r = this.db
      .prepare("SELECT MIN(slice_ms) AS m FROM slices WHERE worker = ? AND outcome = 'done'")
      .get(worker) as { m: number | null };
    return r.m;
  }

  lastSliceMs(worker: string): number | null {
    const r = this.db
      .prepare("SELECT slice_ms AS m FROM slices WHERE worker = ? AND outcome = 'done' ORDER BY rowid DESC LIMIT 1")
      .get(worker) as { m: number } | undefined;
    return r ? r.m : null;
  }
}
