# The worker API

A **worker** is an HTTP server that slices models with the OrcaSlicer CLI. The balancer sits in
front of any number of workers that speak this API, and speaks the same API to its own callers, so
a caller cannot tell the balancer from a single worker. Point a client at one worker today and at
the balancer tomorrow without changing it.

This page is what the balancer needs from a worker. `worker/` implements it with OrcaSlicer (its
`server/app.py`), and `src/testing/fakeWorker.ts` implements it for the tests. Keep all three
in agreement.

Bodies are JSON unless stated otherwise. A refusal carries `{"message": "…"}`.

## `GET /health`

`200 {"ok": true, "orcaVersion": "2.4.1"}`. `orcaVersion` may be absent or `null`.

Anything else counts as a failed health check: another status, `ok` not `true`, or no answer within
`SLICER_HEALTH_TIMEOUT_S`. A worker that reports a version other than
`SLICER_EXPECTED_ORCA_VERSION` is not used. A worker that reports none is used.

## `POST /slice`

`multipart/form-data` with at least a `file` part: the model. Every other part (printer, process
and filament profiles, plate, export type…) is between the caller and the worker. The balancer
passes the body on byte for byte, with its `Content-Type`.

| Answer | Meaning | What the balancer does |
|---|---|---|
| `202` (or `200`) `{"jobId": "…"}` | Accepted. The id must be safe in a URL path segment. | Follows the job. |
| `4xx` `{"message": "…"}` | The request itself is wrong (a missing `file`: `400 "Model file is required for slicing"`). | Fails the job with that message. No re-run: another worker would say the same. |
| `5xx`, no answer, or no `jobId` | The worker is at fault. | Runs the job on another worker; this one cools down. |

A worker may queue jobs of its own. The balancer never sends it more than its capacity at once.

## `WS /slice/{id}/events`

On every connection the worker sends the job's whole history from the start, then new events as
they happen. Each message is one JSON object with a `stage`. The stream ends with exactly one
terminal event, then the worker closes the socket:

- `{"stage": "done", "report": {…}}`
- `{"stage": "failed", "error": "…", "diagnostic": {…}, "report": {…} | null}`

Events before that are passed on to the caller verbatim, typically
`{"stage": "running", "detail": "Generating walls"}`. The worker's own `{"stage": "queued"}` is
dropped, because the balancer has already sent the caller one.

For an id it does not hold, the worker sends `{"stage": "failed", "error": "unknown job"}` (no
`diagnostic`) as the first message and closes. The balancer reads that as "the worker lost the job"
and runs the job elsewhere.

The worker must answer WebSocket pings, as any standard WebSocket server does. The balancer pings
every 10 s; no pong by the next ping counts as a dropped stream. A dropped stream is reconnected
once. If it drops again, the balancer reads `GET /slice/{id}` before giving up on the worker.

### `diagnostic`, and which failures are re-run

The balancer reads two fields of a failure's `diagnostic`:

- **The machine killed the slice:** `exitCode` 137, -9 or 143, or a `detail` containing `Killed`
  or `out of memory`. The job runs again on another worker.
- **Anything else is the slicer's verdict** (a model that cannot be sliced, a bad profile). It is
  passed to the caller verbatim and never re-run.

The balancer's own failures carry `"diagnostic": {"component": "dispatch", …}`. A worker should
use another `component`, e.g. `"slicer"`.

## `GET /slice/{id}`

`200 {"status": "queued" | "running" | "done" | "failed", "stage", "report", "error", "diagnostic"}`,
or `404` for an id it does not hold. The balancer reads this only when the event stream keeps
dropping.

## `GET /slice/{id}/result`

`200` with the sliced file, not empty. `Content-Type` and `Content-Disposition` are passed on to the
caller. The balancer downloads the result once, as soon as `done` arrives, within
`SLICER_RESULT_TIMEOUT_S`, and serves its own copy from then on. A failed download runs the job
again on another worker.

## `DELETE /slice/{id}`

Frees the job's record; the answer is ignored. The balancer sends it only once the slice has ended
(or at `SLICER_ATTEMPT_CEILING_S`), so a worker's DELETE need not stop a running Orca. A worker
should keep a finished job until it is deleted, or for some minutes at least, so the balancer can
collect it after a restart.

## `GET /profiles/{category}` and `GET /profiles/{category}/{name}`

`category` is `printers`, `presets` or `filaments`. The worker's answer (status, `Content-Type`,
body) is passed to the caller as it is. The balancer refuses profile writes with `405`, because a
write would reach one worker only. Keep every worker's profile library the same, outside the
balancer.

## What callers see that a single worker does not show

- The job id is the balancer's own, and the stream starts with its own `{"stage": "queued"}`.
- No event names a worker or says "re-run". After a re-run, the `running` events start again.
- `503` with `Retry-After` while the waiting line is full; `413` for an upload over the size limit.
- Failures of the balancer itself (no worker free in time, a re-run that cannot finish in time):
  `diagnostic.component = "dispatch"`.
- `GET /health` adds `workers: […]`, and `orcaVersion` is the version every up worker agrees on,
  else `null`.
- `GET /workers` and the status page (see the README).
