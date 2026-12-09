# AGENTS.md

Read `README.md` first: what this service is, how it picks a slicer and how it is configured.
Then `deploy/house/README.md`: who calls it in the house and how it is run on the NAS. Keep the
README general; anything particular to the house goes in `deploy/house/`.

- **Single trunk.** Work on `main` in the one checkout; no branches, worktrees or pull requests.
- **Two remotes.** `origin` (git.dev.abaci.one) is the home: its CI deploys. `github`
  (github.com/antialias/slicer-balancer) is a **public** copy: after each push to `origin`, push
  `main` to `github` too, never to `github` alone. Everything committed is public, the house
  details in `deploy/house/` included (owner, 2026-12-09); never commit a secret.
- **A push to `main` deploys to the NAS** and replaces the live slicer address every house slice
  goes through. Commit as you go; push only once the owner has OKed the change. Avoid pushing
  while a slice is running (`GET /workers` shows jobs running and waiting); a deploy mid-slice is
  survivable, not free.
- **The callers' contract is THH's worker API** (`docker/orca-slicer-api/server/app.py` in
  `antialias/things-haunt-house`, written down in `docs/worker-api.md`). Change what callers see
  only together with THH, and keep `docs/worker-api.md` true to it.
- **Verify:** `npm run typecheck` and `npm test` (offline; fake workers in-process). Add a test
  for a fixed bug or new behaviour.
- **Never build images on the laptop**; CI builds them.
