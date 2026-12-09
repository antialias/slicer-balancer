# The house deployment

The balancer as it runs in our house: on the NAS, in front of the attic PC and the NAS's own
worker. The repository's README describes the balancer itself; this page is what is particular to
here.

Everything in the house that slices a model calls `http://orca-slicer:3000`, which is this
service's alias on the NAS's `webgateway` network. Only containers on `webgateway` reach it: there
is no LAN port, and only the status page is routed through Traefik.

## Who calls it

| Caller | Where |
|---|---|
| THH's gateway (things.haunt.house) | `ORCA_SLICER_URL`, `gateway/slicer.py` in `antialias/things-haunt-house` |
| HauntBot's bambu-printer skill (OpenClaw) | `bambu_slice.py`; polls `GET /slice/{id}`, waits up to 600 s |

The callers' contract is the worker API (`docs/worker-api.md`, implemented by `worker/`).
Change what callers see only together with THH.

## The slicers

| Order | Worker | Address | At once | Declared in |
|---|---|---|---|---|
| 1 | `attic`, the owner's flight-sim PC (3–10× faster) | `http://192.168.86.46:3100` | 1 | platform repo: roles `orca-slicer-worker`, `flightsim-slicer-door` |
| 2 | `nas`, THH's `orca-slicer-nas` service | `http://orca-slicer-nas:3000` | 2 | THH `docker-compose.yml` |

Both run the same image, by the same registry digest, with the same profile library. The image
was built by hand on the NAS from THH's `docker/orca-slicer-api/`, which moved here as `worker/`
on 2026-12-09; the digest is pinned in THH's `docker-compose.yml` and the platform repo. The
profiles stay THH's (`docker/orca-slicer-api/data/`). THH's `docs/runbook-orca-bump.md` changes
the image on both machines and `SLICER_EXPECTED_ORCA_VERSION` here together; the next bump can
take the published `ghcr.io/antialias/slicer-balancer-worker` instead of a hand build.

Outputs differ slightly between the machines (first-layer bed-mesh bounds, a fraction of a gram,
last-digit coordinates). The bar is the same print, not the same file (owner, 2026-12-09), so a
re-run may slice on the other machine.

The attic's own port (`192.168.86.46:3100`) is reachable from the whole LAN today (the PC's
firewall profiles are off), and a slice sent there directly bypasses the balancer's limits.
Whether to close it to everyone but the NAS is open with the owner.

## Why the settings are what they are

Set in `docker-compose.yml` here:

- `SLICER_JOB_BUDGET_S=170`: under THH's gateway's 180 s.
- `SLICER_PROFILE_BUDGET_S=8`: under the gateway's 10 s profile fetch.
- `SLICER_ATTEMPT_CEILING_S=600`: HauntBot's own limit.
- `SLICER_MAX_WAITING=10`, `SLICER_MAX_UPLOAD_MB=100`: the largest model file on the NAS was
  ~20 MB on 2026-12-09.
- `SLICER_EXPECTED_ORCA_VERSION=2.4.1`: today's image reports no version, so this keeps nothing
  out yet. The status page shows "–" for Orca until the house runs a worker image that reports
  one (`worker/` does; the pinned image predates that).
- `SLICER_PAGE_SUBTITLE=slicer-balancer · orca-slicer:3000`: the address callers use.

## Running it on the NAS

- **Where:** `/volume1/docker/slicer-balancer/` (compose project `slicer-balancer`, container
  `slicer-balancer`), data in `data/`.
- **Deploys:** every push to `main` deploys (`.woodpecker/deploy.yml`): tests, then the image
  `git.dev.abaci.one/antialias/slicer-balancer:<short sha>`, then `deploy/house/deploy-nas.sh`.
  That script ships `docker-compose.yml`, flips `.env.image` and runs `nas-up.sh` there. Only
  `main`'s newest commit is deployed. A deploy never writes the NAS's `.env`.
- **Logs:** `docker logs slicer-balancer`.
- **See its state:** the status page (below), or `GET /workers` from a container on `webgateway`,
  e.g.
  `docker exec slicer-balancer node -e "fetch('http://127.0.0.1:3000/workers').then(r=>r.text()).then(console.log)"`.
- **Route around the attic without a deploy:** put `SLICER_WORKERS=nas` in the NAS's `.env`, then
  `docker compose --env-file .env --env-file .env.image up -d` in the project directory. Remove the
  line and run it again to bring the attic back.
- **Add or remove a slicer:** add its name to `SLICER_WORKERS` (in order) with
  `SLICER_WORKER_<NAME>_URL`, `_CAPACITY` and `_LABEL` in `docker-compose.yml`, and push.
  A new worker must run the house's worker image by the same digest and the same profile
  library.
- **Roll back:** revert the commit and push; or on the NAS, restore `docker-compose.yml.prev` (each
  deploy keeps the last one) and `up -d` as above.

## The status page

**https://slicers.haunt.house**, behind the house Google sign-in (`google-auth@docker`). Traefik
routes only `GET`/`HEAD` of `/`, `/workers` and `/page/*` there (labels in `docker-compose.yml`);
slicing stays on the LAN name `orca-slicer:3000`. The design, `docs/design/status-page.png`, is
the concept the owner chose on 2026-12-09; keep the page to it.

## History

Built on 2026-12-09 in THH (`slicer-dispatch/`) as the slicer plan's dispatcher, after a trial
showed the attic PC slices 3–10× faster than the NAS. The owner wanted callers not to have to know
where the best slicer is, and the work balanced between the two machines. Moved to its own
repository the same day, with its history. Until then it ran as THH's container
`things-slicer-dispatch`; the first deploy from here took over its job store and the
`orca-slicer` name. THH calls this service like any other caller. The worker's source followed
on 2026-12-09, into `worker/`, so that it could be published with the balancer. The
old data folder `/volume1/docker/things-haunt-house/slicer-dispatch` is still on the NAS, unused.
