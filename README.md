<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img src="docs/brand/logo.svg" alt="slicer-balancer" width="400">
  </picture>
</p>

<p align="center"><b>One address. Every slicer.</b><br>A load balancer for OrcaSlicer slicing servers.</p>

<p align="center">
  <img src="docs/brand/hero.png" alt="Models ride a conveyor into the balancer, which sends each one to whichever slicer is free: a desktop, a NAS or a server rack." width="100%">
</p>

Callers send every slice to one address, and the balancer sends each job to whichever slicer is
free, in an order you choose. Callers never pick a slicer and never see which one did the work.

It does a little more than a plain load balancer, which only forwards a request:

- **It holds the job.** It takes the upload, answers at once with a job id, and keeps the job in
  a line until a slicer is free.
- **It re-runs a lost job.** If a slicer dies mid-job, the job runs again on another one; the
  caller sees one clean result.
- **It keeps the result.** The finished file is downloaded and served from here, so a caller can
  collect it even if the slicer has restarted since.

## Where it fits

It suits anywhere slicing is requested by a program (a web page, a bot, a pipeline) rather than by
a person at a desktop slicer, and more than one machine could do the work.

**A fast PC and an always-on server, at home.** The gaming PC slices ten times faster than the
NAS, but it sleeps at night and reboots for updates. List the PC first with room for one job, and
the NAS second. Jobs go to the PC whenever it is free and fall back to the NAS when it is busy or
off. A job the PC drops mid-reboot runs again on the NAS, and whoever asked just sees it finish.
This is the setup the balancer was built for.

**A classroom at the end of the lesson.** Thirty students press "slice" in the same minute, and
three lab PCs do the work. The waiting line takes the burst in order. Past its limit, a polite
`503` with `Retry-After` tells the app to try again shortly rather than piling on. The status
page, on the classroom screen, shows how long the line is and which machine has which job.

**An instant quote for a print shop.** An online storefront slices every model a customer uploads,
just to price it: print time and filament come back in the slicer's report. Most of those slices
are never printed. Add workers for the busy season and drop them from the list afterwards.
The upload limit and the line keep a careless or hostile flood from taking the shop down.

**A build check for a library of models.** A repository of parametric parts (OpenSCAD, CadQuery)
slices every model on every commit, to catch a change that makes a part unsliceable or doubles its
print time. One CI run fans out a few hundred slices at once. The balancer spreads them over the
slicers there are. A slicer's own failure comes back word for word, so the build log says which
model failed and why.

**A fleet that comes and goes.** Spot or preemptible cloud machines are cheap and can vanish
mid-job. List them first, with one small always-on machine last as the floor. When one is
reclaimed, the health checks take it out within half a minute, and any job it held runs again on
another machine if it can still finish within the time budget.

## The slicers (workers)

A worker is any server that speaks the [worker API](docs/worker-api.md): an asynchronous job API
around the OrcaSlicer CLI (upload a model and get a job id, follow its progress over a WebSocket,
then download the result). The balancer speaks the same API to its callers, so a client written
for one worker works unchanged against the balancer.

`worker/` is one: OrcaSlicer's CLI behind that API, published as
`ghcr.io/antialias/slicer-balancer-worker` (x86_64). Its README covers running it, profiles and
building it. It is AGPL-3.0, as OrcaSlicer is; the balancer is MIT.

Every worker behind one balancer should run the same Orca version with the same profile library:
a re-run may land on another worker, and a profile read is answered by whichever worker is up.
`SLICER_EXPECTED_ORCA_VERSION` keeps out a worker that reports a different version. Different
machines can still produce slightly different files for the same job (last-digit coordinates, for
instance).

## How it picks a slicer

The workers are listed in order in `SLICER_WORKERS`. For each job it takes the first worker that is:

1. **Up:** its last health check answered. Health is polled every `SLICER_HEALTH_INTERVAL_S`
   (10 s); a worker is marked down after `SLICER_HEALTH_FAILURES` (2) failed polls in a row, and
   back up after one good answer. A worker that reports an Orca version other than
   `SLICER_EXPECTED_ORCA_VERSION` is out at once.
2. **Not full:** fewer jobs running on it than its capacity (`SLICER_WORKER_<NAME>_CAPACITY`).
3. **Not cooling down:** a worker that refused or dropped a job is skipped for
   `SLICER_COOLDOWN_S` (60 s).

If none qualifies, the job waits in line, first come first served. If no worker frees up within
`SLICER_JOB_BUDGET_S` (170 s) the job fails with `diagnostic.component = "dispatch"`. Set the
budget a little under your callers' own timeout, so they hear the reason rather than time out.

## Limits

- At most the sum of the workers' capacities run at once.
- **The waiting line holds `SLICER_MAX_WAITING` (10).** While that many jobs are already waiting
  (uploads still arriving count), a new one is refused at once: `503`, `Retry-After:
  SLICER_BUSY_RETRY_AFTER_S` (30), `{"message": "slicer busy: …"}`.
- **Uploads up to `SLICER_MAX_UPLOAD_MB` (100 MB).** A bigger body is refused with `413`, checked
  on `Content-Length` and while it streams, and thrown away as it arrives; it is never held in
  memory.
- A finished job's upload is deleted at once; its result is kept `SLICER_JOB_TTL_S` (15 minutes).

The limits apply to jobs sent through the balancer. A worker that callers can also reach directly
can be sent work around them; keep the workers' own ports closed to everyone but the balancer if
that matters.

## What callers see

The [worker API](docs/worker-api.md), with these endpoints:

- `POST /slice` (multipart, with a `file` part) stores the body under `<DATA_DIR>/jobs/<id>/` and
  answers `202 {jobId}` before touching a worker. No `file` part: `400`, as a worker answers.
- `WS /slice/{id}/events` replays the job's events from the start, then live: `{"stage":"queued"}`,
  the worker's `running` events verbatim, and exactly one terminal event (`done` or `failed`). No
  event names a worker or mentions a re-run; after one, the `running` events start again from
  the beginning.
- `GET /slice/{id}`: the status snapshot (`status, stage, report, error, diagnostic`).
- `GET /slice/{id}/result`: the result, from the balancer's own copy. `409` before done, `404` for
  an unknown job.
- `DELETE /slice/{id}`: the job is gone for the caller at once (`204`, then `404`). It is **not**
  passed to a worker mid-slice, because a worker's DELETE need not stop a running Orca. The
  balancer follows the worker's job to its end, throws the result away, and only then frees the
  slot.
- `GET /profiles/{category}[/{name}]`: relayed to the up workers in order, then the others, all
  within `SLICER_PROFILE_BUDGET_S` (8 s; keep it under your callers' timeout for a profile read).
  Profile writes are refused with `405`: they would reach one worker only.
- `GET /health`: `{ok, orcaVersion, workers:[…]}`. `ok` = at least one worker up; `orcaVersion` =
  the version every up worker reports, else `null`.
- `GET /workers`: the operator view. The order, the number of jobs waiting and the limits, each
  worker's state (up and why, jobs running, cooldown, Orca version, last health check, fastest and
  last slice time), what is slicing and waiting now, the last 50 slices (`worker, attempt,
  queuedMs, sliceMs, bytesIn, bytesOut, outcome`) and every slice of the last day.

## Re-running a job

- **Re-run on another worker** when: the submit is refused (5xx) or unreachable; the event stream
  drops twice in a row (or stops answering pings) and the worker's `GET /slice/{id}` is
  unreachable or 404; the worker says the job is unknown; the result download fails; or the slice
  was killed by the machine (`exitCode` 137, -9 or 143, or `Killed` / `out of memory`).
- Each worker is tried at most once per job. A re-run starts only if the time used so far plus that
  worker's shortest recorded slice (`SLICER_RETRY_ESTIMATE_S`, 20 s, if none) fits in the budget;
  otherwise the job fails at once. It also fails at once when every untried worker is down.
- **Never re-run** a slicer's own failure (any other `failed` terminal): it is relayed verbatim. A
  worker's `4xx` is the request's fault and is not re-run either.
- The budget never cuts off a running slice. Only `SLICER_ATTEMPT_CEILING_S` (600 s) does: past it
  the attempt is given up (DELETE on the worker, a dispatch failure, the slot freed, one loud
  `ATTEMPT CEILING` log line). Set it to the longest slice anyone would wait for.
- On a lost stream or worker the slot is freed although that Orca may still be running; the
  cooldown keeps new work off the worker meanwhile.

## Durable jobs

SQLite through `node:sqlite` (`<DATA_DIR>/dispatch.sqlite`: `jobs`, `events`, `slices`) and the
bodies on disk under `<DATA_DIR>/jobs/<id>/`. On boot every unfinished job is picked up again: a
job a worker holds is followed on that worker (events already relayed are skipped), a job the
worker lost is re-run on another within the budget, and a job that never reached a worker is
queued again. A restart mid-slice is survivable; still avoid one. The `slices` table keeps the
last 1000 attempts.

## The status page

The balancer serves a read-only page at `/`: the workers in order (up or down, how full, fastest
and last slice, when last checked), what is slicing and waiting now, a day of slice times per
worker, the last five slices and the settings. It reads `GET /workers` every 5 s and changes
nothing. Each worker's name on it is `SLICER_WORKER_<NAME>_LABEL`; the line under the title is
`SLICER_PAGE_SUBTITLE`.

The balancer has no sign-in of its own, and `/workers` lists the workers' addresses. Keep the
balancer on a private network. To show the page elsewhere, route only `GET`/`HEAD` of `/`,
`/workers` and `/page/*` through a reverse proxy, behind your own sign-in.

The page is three files in `page/` (no build). Its design is `docs/design/status-page.png`.

## Running it

Three ways, all reading the same settings:

- **Docker:** `ghcr.io/antialias/slicer-balancer` (amd64 and arm64). `deploy/example/docker-compose.yml`
  runs it with a worker beside it and a second worker on another machine.
- **npm** (Node 22.13 or newer): `npx slicer-balancer --env-file slicer-balancer.env`, or
  `npm install -g slicer-balancer`. `deploy/example/slicer-balancer.env` is a settings file to
  start from.
- **Homebrew:** `brew tap antialias/tap`, `brew trust antialias/tap` (Homebrew 7 loads formulae
  only from taps you trust), `brew install slicer-balancer`; set the workers in
  `$(brew --prefix)/etc/slicer-balancer.env`, then `brew services start slicer-balancer`.

`slicer-balancer --help` lists the essentials:

- Set `SLICER_WORKERS` and each worker's `SLICER_WORKER_<NAME>_URL`.
- Keep `DATA_DIR` on persistent storage: the job store lives there.
- Point callers at `http://<balancer>:3000` instead of a worker.
- **Logs** go to stdout. There is one line per finished job (`slice done job=… worker=… attempt=…
  queued_ms=… slice_ms=… in_bytes=… out_bytes=… outcome=…`) and one per re-run (`failover job=…
  from=… to=… cause=…`).
- **Take a worker out** by leaving it off `SLICER_WORKERS` and restarting the balancer.
- **Add a worker** by adding its name to `SLICER_WORKERS` (in order), with
  `SLICER_WORKER_<NAME>_URL`, `_CAPACITY` and `_LABEL`.

## Settings

| Variable | Default | |
|---|---|---|
| `SLICER_WORKERS` | — (required) | The workers, in order of preference: `fast,slow` |
| `SLICER_WORKER_<NAME>_URL` | — (required) | Each worker's base URL |
| `SLICER_WORKER_<NAME>_CAPACITY` | unbounded | Slices at once; `0` = unbounded |
| `SLICER_WORKER_<NAME>_LABEL` | the name | What the status page calls it |
| `SLICER_EXPECTED_ORCA_VERSION` | unset | A worker reporting another version is not used |
| `SLICER_JOB_BUDGET_S` | `170` | Waiting and re-run budget; a little under your callers' timeout |
| `SLICER_MAX_WAITING` | `10` | Jobs waiting before new ones get `503`; `0` = no limit |
| `SLICER_BUSY_RETRY_AFTER_S` | `30` | `Retry-After` on that `503` |
| `SLICER_MAX_UPLOAD_MB` | `100` | Largest accepted upload (`413` over it); `0` = no limit |
| `SLICER_ATTEMPT_CEILING_S` | `600` | A running attempt past this is given up |
| `SLICER_HEALTH_INTERVAL_S` | `10` | Health poll interval |
| `SLICER_HEALTH_TIMEOUT_S` | `3` | Health poll timeout |
| `SLICER_HEALTH_FAILURES` | `2` | Failed polls in a row before an up worker is marked down |
| `SLICER_COOLDOWN_S` | `60` | No new work after a transport failure |
| `SLICER_RETRY_ESTIMATE_S` | `20` | Slice-time estimate for a worker with no finished slice |
| `SLICER_SUBMIT_TIMEOUT_S` | `30` | Sending one upload to a worker |
| `SLICER_RESULT_TIMEOUT_S` | `120` | Downloading one result from a worker |
| `SLICER_PROFILE_BUDGET_S` | `8` | A whole profile read, every worker tried |
| `SLICER_JOB_TTL_S` | `900` | Keep a finished job this long |
| `SLICER_PAGE_SUBTITLE` | `slicer-balancer` | The status page's line under its title |
| `DATA_DIR` | `./data` (`/data` in the image) | The job store |
| `PORT` | `3000` | |

## Developing

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest: in-process fake workers, offline
npm run build       # esbuild: src/ into dist/index.js, the published command
npm run dev         # run from src/ with tsx
```

To look at the page, run the balancer against two fake workers (the tests' `FakeWorker`) and open
`http://127.0.0.1:<port>/`; check it against `docs/design/status-page.png` at 1920×1280 and on a
phone width.

The fake worker (`src/testing/fakeWorker.ts`) implements the worker API and can be scripted:
delay, drop the stream, die, restart, a slicer failure, a killed slice, a version. Like the worker
it was modelled on, its DELETE drops the record while the "slice" keeps occupying the machine.
Node 22.13 or newer (unflagged `node:sqlite`); the image pins 22.17. The worker has its own
tests (`worker/README.md`, "Testing"). Set `SLICER_TEST_LOG=1` to
see the balancer's log lines during the tests.

## Deployments

`deploy/example/` is the starting point above. `deploy/house/` is the deployment this was built
for, with its own README.

## Licence

MIT: see `LICENSE`. `worker/` is AGPL-3.0 (`worker/LICENSE`). The logo and pictures are in `docs/brand/`: `logo.svg`, `logo-dark.svg`,
`mark.svg`, `icon.svg`, the banner `hero.png`, and `social.jpg` for link previews.
