/** Dispatcher configuration, read once from the environment (compose sets it). */

export interface WorkerConfig {
  /** Ladder name, e.g. "attic". Used in logs and GET /workers only — never on a caller's stream. */
  name: string;
  /** What the status page calls it, e.g. "Attic PC" (SLICER_WORKER_<NAME>_LABEL; default the name). */
  label: string;
  /** Base URL of an orca-slicer-api worker, e.g. http://192.168.86.46:3100. */
  url: string;
  /** Max concurrent slices the dispatcher sends it; Infinity = unbounded. */
  capacity: number;
}

export interface Config {
  port: number;
  dataDir: string;
  /** In ladder order: a job goes to the first qualifying worker. */
  workers: WorkerConfig[];
  /** When set, a worker that REPORTS a different orcaVersion is not up. Absent report ≠ mismatch. */
  expectedOrcaVersion: string | null;
  jobBudgetMs: number;
  /** POST /slice is refused with 503 while this many jobs are waiting for a worker (uploads still
   * arriving count, so a flood cannot get past it); 0 = no limit. */
  maxWaiting: number;
  /** POST /slice bodies over this are refused with 413 (read and thrown away, never held); 0 = no limit. */
  maxUploadBytes: number;
  /** A running attempt past this is given up (DELETE on the worker, slot freed, job failed).
   * The budget above never cuts a running slice; this only bounds one that never ends. */
  attemptCeilingMs: number;
  /** Whole profile relay, all workers tried: under the gateway's 10 s profile fetch. */
  profileBudgetMs: number;
  healthIntervalMs: number;
  healthTimeoutMs: number;
  cooldownMs: number;
  jobTtlMs: number;
  /** Estimate of a slice on a worker that has never finished one (the retry guard). */
  defaultSliceEstimateMs: number;
  /** WS keepalive to a worker: ping every this often; no pong by the next ping = dropped. */
  wsPingMs: number;
  /** Timeouts for single calls to a worker. */
  submitTimeoutMs: number;
  statusTimeoutMs: number;
  resultTimeoutMs: number;
  wsOpenTimeoutMs: number;
}

function num(env: NodeJS.ProcessEnv, key: string, dflt: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return dflt;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0) throw new Error(`${key} must be a non-negative number, got ${raw}`);
  return v;
}

/** Parse the worker ladder: SLICER_WORKERS=attic,nas plus SLICER_WORKER_<NAME>_URL, optional
 * SLICER_WORKER_<NAME>_CAPACITY (unset or 0 = unbounded) and SLICER_WORKER_<NAME>_LABEL. */
export function parseWorkers(env: NodeJS.ProcessEnv): WorkerConfig[] {
  const names = (env.SLICER_WORKERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error("SLICER_WORKERS is required (e.g. attic,nas)");
  if (new Set(names).size !== names.length) throw new Error("SLICER_WORKERS names must be unique");
  return names.map((name) => {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) throw new Error(`bad worker name: ${name}`);
    const key = name.toUpperCase().replace(/-/g, "_");
    const url = env[`SLICER_WORKER_${key}_URL`];
    if (!url) throw new Error(`SLICER_WORKER_${key}_URL is required`);
    const cap = num(env, `SLICER_WORKER_${key}_CAPACITY`, 0);
    const label = env[`SLICER_WORKER_${key}_LABEL`]?.trim() || name;
    return { name, label, url: url.replace(/\/+$/, ""), capacity: cap === 0 ? Infinity : Math.floor(cap) };
  });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: num(env, "PORT", 3000),
    dataDir: env.DATA_DIR || "/data",
    workers: parseWorkers(env),
    expectedOrcaVersion: env.SLICER_EXPECTED_ORCA_VERSION || null,
    jobBudgetMs: num(env, "SLICER_JOB_BUDGET_S", 170) * 1000,
    maxWaiting: Math.floor(num(env, "SLICER_MAX_WAITING", 10)),
    maxUploadBytes: Math.floor(num(env, "SLICER_MAX_UPLOAD_MB", 100) * 1024 * 1024),
    attemptCeilingMs: num(env, "SLICER_ATTEMPT_CEILING_S", 600) * 1000,
    profileBudgetMs: 8_000,
    healthIntervalMs: num(env, "SLICER_HEALTH_INTERVAL_S", 10) * 1000,
    healthTimeoutMs: num(env, "SLICER_HEALTH_TIMEOUT_S", 3) * 1000,
    cooldownMs: num(env, "SLICER_COOLDOWN_S", 60) * 1000,
    jobTtlMs: num(env, "SLICER_JOB_TTL_S", 900) * 1000,
    defaultSliceEstimateMs: num(env, "SLICER_RETRY_ESTIMATE_S", 20) * 1000,
    wsPingMs: 10_000,
    submitTimeoutMs: 30_000,
    statusTimeoutMs: 5_000,
    resultTimeoutMs: 120_000,
    wsOpenTimeoutMs: 10_000,
  };
}
