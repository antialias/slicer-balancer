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
- **The callers' contract is the worker API** (`docs/worker-api.md`), implemented by `worker/`
  (moved here from things-haunt-house, 2026-12-09) and by the tests' fake worker. THH's gateway
  and HauntBot call it: change what callers see only together with THH, and keep the doc, the
  worker and the fake in agreement.
- **`worker/` is AGPL-3.0**, built on afkfelix/orca-slicer-api and OrcaSlicer; the rest is MIT.
  The house's workers are pinned to an image built before the move (THH's compose and the
  platform repo); moving them to a published worker image is a supervised Orca bump
  (THH `docs/runbook-orca-bump.md`).
- **Verify:** `npm run typecheck` and `npm test` (offline; fake workers in-process); for
  `worker/`, its pytest suite (`worker/README.md`, "Testing"). Add a test for a fixed bug or new
  behaviour.
- **Never build images on the laptop**; CI builds them: Woodpecker the house's balancer image,
  GitHub Actions the published images.

## Releasing

1. Bump `version` in `package.json` (`npm version X.Y.Z --no-git-tag-version`), commit, and land
   it as usual (origin, then github).
2. Tag `vX.Y.Z` and push the tag to origin, then github. `.github/workflows/release.yml` builds
   and publishes both images to ghcr.io; Woodpecker ignores tags.
3. `npm publish` (its prepack builds `dist/`; needs the owner's npm login).
4. In `antialias/homebrew-tap`, point `Formula/slicer-balancer.rb` at the new npm tarball and its
   sha256 (`curl -sL <tarball> | shasum -a 256`), `brew audit --strict slicer-balancer`, push.
