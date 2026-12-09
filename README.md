# slicer-dispatch — the slicer dispatcher

Callers slice at `http://orca-slicer:3000`: the gateway (`ORCA_SLICER_URL`, `gateway/slicer.py`)
and HauntBot's bambu-printer skill (`bambu_slice.py`). That name is this service. It speaks the
OrcaSlicer worker's wire contract exactly (`docker/orca-slicer-api/server/app.py`) and sends each
slice to one of two workers running the same image by the same registry digest:

| Ladder | Worker | Capacity |
|---|---|---|
| 1 | `attic`, the owner's PC, `http://192.168.86.46:3100` (3–10× faster) | 1 slice at a time |
| 2 | `nas`, the `orca-slicer-nas` service, `http://orca-slicer-nas:3000` | 2 slices at a time |

Every job goes to whichever worker is free; when both are, the attic. Outputs differ slightly
between the machines (first-layer bed-mesh bounds, a fraction of a gram, last-digit coordinates);
the bar is the same print, not the same file (owner, 2026-12-09), so a failover may re-run a
slice on the other machine. The design is the slicer plan's §3.

## What it does

- `POST /slice` stores the request body under `/data/jobs/<id>/`, inserts the job and answers
  `202 {jobId}` before touching a worker. A request with no `file` part is refused with 400 as
  the worker would. While `SLICER_MAX_WAITING` jobs are already waiting for a worker (uploads
  still arriving count), a new one is refused at once with `503` and `Retry-After: 30`; a body
  over `SLICER_MAX_UPLOAD_MB` is refused with `413` and thrown away as it arrives. Both answer
  `{"message": …}`, which the gateway shows as `slice failed (HTTP 503): slicer busy: …`.
  A finished job's upload is deleted at once; its result is kept for the TTL.
- `WS /slice/{id}/events` replays the job's events from the start, then live: the dispatcher's
  `{"stage":"queued"}`, the worker's `running` events verbatim, and exactly one terminal event.
  No event names a worker or mentions a retry; after a failover the `running` events start again
  from "starting slicer".
- `GET /slice/{id}` is the status snapshot (`status, stage, report, error, diagnostic`).
- `GET /slice/{id}/result` is served from the dispatcher's own copy, downloaded from the worker
  before `done` is emitted. `409` before done, `404` for an unknown job.
- `DELETE /slice/{id}` removes the job for the caller at once (`204`, then `404`). It is **not**
  passed to the worker while the slice runs: the worker's DELETE drops its record but never kills
  the Orca subprocess, so Orca would run on, orphaned, with nothing left to say when it ends.
  Instead the dispatcher keeps following the worker's job to its own end, discards the result,
  and only then frees that worker's slot (and the worker's record). Jobs also expire 15 min after
  they end; an unfinished row older than ceiling + budget + TTL, or a body directory with no row,
  is swept too.
- `GET /profiles/{category}[/{name}]` is relayed to the up workers in ladder order, then the
  others (the libraries are identical by construction), the whole relay inside 8 s — under the
  gateway's 10 s profile timeout, since a switched-off attic can hang a connect. Profile writes
  are `405`: one would desynchronise the libraries.
- `GET /health`: `{ok, orcaVersion, workers:[…]}`. `ok` = at least one worker up. `orcaVersion`
  is the version every up worker reports, else `null`. Today's worker image reports none, so it
  is `null` and the gateway's #336 tripwire says "undetermined", as before the dispatcher.
- `GET /workers`: the operator view: the ladder, the number of jobs waiting and the limits,
  each worker's health, reason, in-flight count, cooldown and slice times, and the last 50 attempts (`worker, attempt, queuedMs, sliceMs,
  bytesIn, bytesOut, outcome`).

## Choosing a worker, and failing over

- Each worker's `/health` is polled every 10 s (3 s timeout). **Up** = it answered `ok:true`; an
  up worker goes down only at the second failed poll in a row (one slow answer from a loaded NAS
  is not an outage; a failed submit already cools a worker down). A worker that reports an
  `orcaVersion` different from `SLICER_EXPECTED_ORCA_VERSION` is out at once (logged); one that
  reports no version is up.
- **Accepting** = up, under its capacity, and not cooling down. A transport failure (unreachable,
  5xx, a stream that cannot be held) cools a worker down for 60 s.
- A job goes to the first accepting worker in ladder order. If none is, it waits in FIFO order;
  if none becomes free within the 170 s budget it fails with `diagnostic.component = "dispatch"`.
- **Re-run on the other worker** when: the submit is refused (5xx) or unreachable; the event
  stream drops twice in a row (or stops answering pings) and the worker's `GET /slice/{id}` is
  unreachable or 404; the worker says the job is unknown; the result download fails; or the
  slice died of infrastructure (`exitCode` 137, -9 or 143, or `Killed` / `out of memory`). Each
  worker is tried at most once per job, and a re-run starts only if the time used so far plus
  that worker's shortest recorded slice (20 s if none) fits in the budget; otherwise the job
  fails at once. It also fails at once when every untried worker is down; it waits only for one
  that is up but busy (or not yet polled, just after a boot). Slice times are measured from the
  attempt's persisted start, so an attempt picked up again after a restart records its whole
  length.
- On a lost stream or worker the slot is freed although that Orca may still be running there
  (nothing can see when it ends); the 60 s cooldown keeps new work off the worker meanwhile.
- **Never re-run** a slicer's own failure (exit 155, RC 156/139, a non-zero Orca `return_code`):
  it is relayed verbatim, so the gateway's `classify_slice_failure` keeps working. A 4xx from a
  worker's submit is the request's fault and is not re-run either.
- The budget never cuts off a running slice: the gateway gives up at its own 180 s, and HauntBot
  waits up to 600 s. Only `SLICER_ATTEMPT_CEILING_S` (600 s) does: past it the attempt is given up
  for good — DELETE on the worker (best effort; its Orca may live on), a dispatch failure for a
  caller still waiting, the slot freed, and one loud `ATTEMPT CEILING` log line naming the worker.

Logs: one line per finished job (`slice done job=… worker=… attempt=… queued_ms=… slice_ms=…
in_bytes=… out_bytes=… outcome=…`) and one per failover (`failover job=… from=… to=… cause=…`).

## Durable jobs

SQLite through `node:sqlite` (`/data/dispatch.sqlite`: `jobs`, `events`, `slices`) and the bodies
on disk under `/data/jobs/<id>/`. The service is recreated on every deploy; on boot every
unfinished job is picked up again: a job a worker holds is followed on that worker (its events
replay, and the ones already relayed are skipped), a job the worker lost is re-run on the other
within the budget, and a job that never reached a worker is queued again. A deploy mid-slice is
survivable; still avoid one.

## Environment

| Variable | Default | |
|---|---|---|
| `SLICER_WORKERS` | — (required) | The ladder, in order: `attic,nas` |
| `SLICER_WORKER_<NAME>_URL` | — (required) | Each worker's base URL |
| `SLICER_WORKER_<NAME>_CAPACITY` | unbounded | Concurrent slices; `0` = unbounded |
| `SLICER_EXPECTED_ORCA_VERSION` | unset | A worker reporting another version is not used |
| `SLICER_JOB_BUDGET_S` | `170` | Waiting and failover budget (under the gateway's 180 s) |
| `SLICER_MAX_WAITING` | `10` | Jobs waiting for a worker before new ones get `503`; `0` = no limit |
| `SLICER_MAX_UPLOAD_MB` | `100` | Largest accepted request body (`413` over it); `0` = no limit |
| `SLICER_ATTEMPT_CEILING_S` | `600` | A running attempt past this is given up (HauntBot's own limit) |
| `SLICER_HEALTH_INTERVAL_S` | `10` | Health poll interval |
| `SLICER_HEALTH_TIMEOUT_S` | `3` | Health poll timeout |
| `SLICER_COOLDOWN_S` | `60` | No new work after a transport failure |
| `SLICER_RETRY_ESTIMATE_S` | `20` | Slice-time estimate for a worker with no finished slice |
| `SLICER_JOB_TTL_S` | `900` | Keep a finished job this long |
| `DATA_DIR` | `/data` | The job store |
| `PORT` | `3000` | |

Compose sets them on the `orca-slicer` service (`docker-compose.yml`). To route around the attic
without a deploy, set `SLICER_WORKERS=nas` in the NAS `.env` and `docker compose up -d orca-slicer`.

## Rollback

Revert the cutover commit (the one that made `orca-slicer` this service) and push: the NAS worker
takes the `orca-slicer` name back. On the NAS without a deploy, restore `docker-compose.yml.prev`
(each deploy writes it) and `docker compose up -d --remove-orphans`.

## Developing

```sh
cd slicer-dispatch
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest: in-process fake workers, offline
```

The fake worker (`src/testing/fakeWorker.ts`) implements the worker's contract and is scriptable
(delay, drop the stream, die, restart, a slicer failure, an infrastructure death, a version). Like
the real worker, its DELETE drops the record while the "slice" keeps occupying the machine.
Node 22.13 or newer (unflagged `node:sqlite`); the image pins 22.17.
