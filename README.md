# slicer-balancer

A load balancer for slicers. Everything in the house that slices a model calls one address,
`http://orca-slicer:3000`, and this service sends each job to whichever OrcaSlicer worker is free.
Callers never pick a slicer and never see which one did the work.

It does a little more than a plain load balancer, which only forwards a request:

- **It holds the job.** It takes the upload, answers at once with a job id, and keeps the job in
  a line until a slicer is free.
- **It re-runs a lost job.** If a slicer dies mid-job, the job runs again on the other one; the
  caller sees one clean result.
- **It keeps the result.** The finished file is downloaded and served from here, so a caller can
  collect it even if the slicer has restarted since.

## Who calls it

| Caller | Where |
|---|---|
| THH's gateway (things.haunt.house) | `ORCA_SLICER_URL`, `gateway/slicer.py` in `antialias/things-haunt-house` |
| HauntBot's bambu-printer skill (OpenClaw) | `bambu_slice.py`; polls `GET /slice/{id}`, waits up to 600 s |

Only containers on the NAS's `webgateway` network reach it: there is no LAN port and no Traefik
route.

## The slicers

| Order | Worker | Address | At once | Declared in |
|---|---|---|---|---|
| 1 | `attic`, the owner's flight-sim PC (3–10× faster) | `http://192.168.86.46:3100` | 1 | platform repo: roles `orca-slicer-worker`, `flightsim-slicer-door` |
| 2 | `nas`, THH's `orca-slicer-nas` service | `http://orca-slicer-nas:3000` | 2 | THH `docker-compose.yml` |

Both run the same image, by the same registry digest, with the same profile library. The image is
THH's (`docker/orca-slicer-api/`: a small job server around the OrcaSlicer CLI, with THH's
patches), and so are the Orca version and the profiles; this repo only balances between the two.
THH's `docs/runbook-orca-bump.md` changes the image on both machines and
`SLICER_EXPECTED_ORCA_VERSION` here together.

Outputs differ slightly between the machines (first-layer bed-mesh bounds, a fraction of a gram,
last-digit coordinates). The bar is the same print, not the same file (owner, 2026-12-09), so a
re-run may slice on the other machine.

## How it picks a slicer

For each job, in the order above, it takes the first worker that is:

1. **Up:** its last health check answered. Health is polled every 10 s (3 s timeout); a worker is
   marked down only at the second failed poll in a row, and back up after one good answer. A
   worker that reports an Orca version other than `SLICER_EXPECTED_ORCA_VERSION` is out at once.
2. **Not full:** fewer jobs running on it than its limit (attic 1, NAS 2).
3. **Not cooling down:** a worker that refused or dropped a job is skipped for 60 s.

If none qualifies, the job waits in line, first come first served. If no slicer frees up within
170 s it fails with `diagnostic.component = "dispatch"` (the gateway gives up at 180 s).

## Limits

- At most 3 slices run at once (attic 1 + NAS 2).
- **The line holds 10.** While 10 jobs are already waiting (uploads still arriving count), a new
  one is refused at once: `503`, `Retry-After: 30`, `{"message": "slicer busy: …"}`. THH's gateway
  shows it as `slice failed (HTTP 503): slicer busy: …`.
- **Uploads up to 100 MB.** A bigger body is refused with `413`, checked on `Content-Length` and
  while it streams, and thrown away as it arrives; it is never held in memory.
- A finished job's upload is deleted at once; its result is kept 15 minutes.

The attic's own port (`192.168.86.46:3100`) is reachable from the whole LAN today (the PC's
firewall profiles are off), and a slice sent there directly bypasses these limits. Whether to
close it to everyone but the NAS is open with the owner.

## What callers see

It speaks the worker's own API exactly (THH `docker/orca-slicer-api/server/app.py`), so callers did
not change when it went in.

- `POST /slice` (multipart, with a `file` part) stores the body under `/data/jobs/<id>/` and
  answers `202 {jobId}` before touching a worker. No `file` part: `400`, as the worker answers.
- `WS /slice/{id}/events` replays the job's events from the start, then live: `{"stage":"queued"}`,
  the worker's `running` events verbatim, and exactly one terminal event (`done` or `failed`). No
  event names a worker or mentions a re-run; after one, the `running` events start again from
  "starting slicer".
- `GET /slice/{id}`: the status snapshot (`status, stage, report, error, diagnostic`).
- `GET /slice/{id}/result`: the result, from this service's own copy. `409` before done, `404` for
  an unknown job.
- `DELETE /slice/{id}`: the job is gone for the caller at once (`204`, then `404`). It is **not**
  passed to a worker mid-slice: the worker's DELETE drops its record but never kills the Orca
  process, so Orca would run on unseen. The balancer follows the worker's job to its end, throws
  the result away, and only then frees the slot.
- `GET /profiles/{category}[/{name}]`: relayed to the up workers, then the others, all inside 8 s
  (under the gateway's 10 s). Profile writes are `405`: they would make the two libraries differ;
  profiles change through THH.
- `GET /health`: `{ok, orcaVersion, workers:[…]}`. `ok` = at least one worker up; `orcaVersion` =
  the version every up worker reports, else `null` (today's image reports none).
- `GET /workers`: the operator view. The order, the number of jobs waiting and the limits, each
  worker's state (up and why, jobs running, cooldown, Orca version, last health check, fastest and
  last slice time) and the last 50 slices (`worker, attempt, queuedMs, sliceMs, bytesIn, bytesOut,
  outcome`).

## Re-running a job

- **Re-run on the other worker** when: the submit is refused (5xx) or unreachable; the event
  stream drops twice in a row (or stops answering pings) and the worker's `GET /slice/{id}` is
  unreachable or 404; the worker says the job is unknown; the result download fails; or the slice
  died of infrastructure (`exitCode` 137, -9 or 143, or `Killed` / `out of memory`).
- Each worker is tried at most once per job, and a re-run starts only if the time used so far plus
  that worker's shortest recorded slice (20 s if none) fits in the 170 s; otherwise the job fails at
  once. It also fails at once when every untried worker is down.
- **Never re-run** a slicer's own failure (exit 155, RC 156/139, a non-zero Orca `return_code`): it
  is relayed verbatim, so THH's `classify_slice_failure` keeps working. A worker's `4xx` is the
  request's fault and is not re-run either.
- The 170 s never cuts off a running slice. Only `SLICER_ATTEMPT_CEILING_S` (600 s) does: past it
  the attempt is given up (DELETE on the worker, a dispatch failure, the slot freed, one loud
  `ATTEMPT CEILING` log line).
- On a lost stream or worker the slot is freed although that Orca may still be running; the 60 s
  cooldown keeps new work off the worker meanwhile.

## Durable jobs

SQLite through `node:sqlite` (`/data/dispatch.sqlite`: `jobs`, `events`, `slices`) and the bodies on
disk under `/data/jobs/<id>/`. On boot every unfinished job is picked up again: a job a worker holds
is followed on that worker (events already relayed are skipped), a job the worker lost is re-run on
the other within the budget, and a job that never reached a worker is queued again. A deploy
mid-slice is survivable; still avoid one. The `slices` table keeps the last 1000 attempts.

## The status page

**https://slicers.haunt.house**, behind the house Google sign-in: the slicers in their order (up or
down, how full, fastest and last slice, when last checked), what is slicing and waiting now, a day
of slice times per slicer, the last five slices and the settings. It reads `GET /workers` every 5 s
and changes nothing. Traefik routes only `GET`/`HEAD` of `/`, `/workers` and `/page/*` there
(labels in `docker-compose.yml`); slicing stays on the LAN name `orca-slicer:3000`.

The page is three files in `page/` (no build), served by the balancer itself. Its design is
`docs/design/status-page.png`, the concept chosen on 2026-12-09 (brief beside it); keep the page to
it. Each slicer's name on the page is `SLICER_WORKER_<NAME>_LABEL`.

## Running it

- **On the NAS:** `/volume1/docker/slicer-balancer/` (compose project `slicer-balancer`, container
  `slicer-balancer`), data in `data/`. Every push to `main` deploys it (`.woodpecker/deploy.yml`):
  tests, image `git.dev.abaci.one/antialias/slicer-balancer:<short sha>`, then
  `scripts/deploy-nas.sh`, which ships `docker-compose.yml`, flips `.env.image` and runs
  `scripts/nas-up.sh` there. The NAS's `.env` is never written by a deploy.
- **Logs:** `docker logs slicer-balancer`. One line per finished job (`slice done job=… worker=…
  attempt=… queued_ms=… slice_ms=… in_bytes=… out_bytes=… outcome=…`) and one per re-run
  (`failover job=… from=… to=… cause=…`).
- **See its state:** the status page (above), or `GET /workers` from a container on `webgateway`, e.g.
  `docker exec slicer-balancer node -e "fetch('http://127.0.0.1:3000/workers').then(r=>r.text()).then(console.log)"`.
- **Route around the attic without a deploy:** put `SLICER_WORKERS=nas` in the NAS's `.env`, then
  `docker compose --env-file .env --env-file .env.image up -d` in the project directory. Remove the
  line and run it again to bring the attic back.
- **Add or remove a slicer:** add its name to `SLICER_WORKERS` (in order) with
  `SLICER_WORKER_<NAME>_URL`, `_CAPACITY` and `_LABEL` in `docker-compose.yml`, and push.
  A new worker must run THH's slicer image by the same digest and the same profile library.
- **Roll back:** revert the commit and push; or on the NAS, restore `docker-compose.yml.prev` (each
  deploy keeps the last one) and `up -d` as above.

## Settings

| Variable | Default | |
|---|---|---|
| `SLICER_WORKERS` | — (required) | The order: `attic,nas` |
| `SLICER_WORKER_<NAME>_URL` | — (required) | Each worker's base URL |
| `SLICER_WORKER_<NAME>_CAPACITY` | unbounded | Slices at once; `0` = unbounded |
| `SLICER_WORKER_<NAME>_LABEL` | the name | What the status page calls it |
| `SLICER_EXPECTED_ORCA_VERSION` | unset | A worker reporting another version is not used |
| `SLICER_JOB_BUDGET_S` | `170` | Waiting and re-run budget (under the gateway's 180 s) |
| `SLICER_MAX_WAITING` | `10` | Jobs waiting before new ones get `503`; `0` = no limit |
| `SLICER_MAX_UPLOAD_MB` | `100` | Largest accepted upload (`413` over it); `0` = no limit |
| `SLICER_ATTEMPT_CEILING_S` | `600` | A running attempt past this is given up (HauntBot's own limit) |
| `SLICER_HEALTH_INTERVAL_S` | `10` | Health poll interval |
| `SLICER_HEALTH_TIMEOUT_S` | `3` | Health poll timeout |
| `SLICER_COOLDOWN_S` | `60` | No new work after a transport failure |
| `SLICER_RETRY_ESTIMATE_S` | `20` | Slice-time estimate for a worker with no finished slice |
| `SLICER_JOB_TTL_S` | `900` | Keep a finished job this long |
| `DATA_DIR` | `/data` | The job store |
| `PORT` | `3000` | |

`docker-compose.yml` sets the house's values.

## Developing

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest: in-process fake workers, offline
```

To look at the page, run the balancer against two fake workers (the tests' `FakeWorker`) and open
`http://127.0.0.1:<port>/`; check it against `docs/design/status-page.png` at 1920×1280 and on a
phone width.

The fake worker (`src/testing/fakeWorker.ts`) implements the worker's API and can be scripted:
delay, drop the stream, die, restart, a slicer failure, an infrastructure death, a version. Like the
real worker, its DELETE drops the record while the "slice" keeps occupying the machine. Node 22.13
or newer (unflagged `node:sqlite`); the image pins 22.17.

## History

Built on 2026-12-09 in THH (`slicer-dispatch/`) as the slicer plan's dispatcher, after a trial
showed the attic PC slices 3–10× faster than the NAS. The owner wanted callers not to have to know
where the best slicer is, and the work balanced between the two machines. Moved here the same day,
with its history; THH keeps the slicer image and calls this service like any other caller.
