# The worker

An OrcaSlicer worker for slicer-balancer: OrcaSlicer's command-line slicer behind the worker API
(`../docs/worker-api.md`), in a Docker image. Run one on each machine that should slice and list
them in the balancer's `SLICER_WORKERS`. Anything else that speaks the same API works too; this is
the one the balancer was built with.

It is built on [afkfelix/orca-slicer-api](https://github.com/afkfelix/orca-slicer-api), whose image
supplies OrcaSlicer and its libraries. Its HTTP layer is replaced by `server/app.py`, which takes a
slice and answers at once with a job id, streams progress over a WebSocket, and reports a failure
with the slicer's own exit code and log. Two more things are added: a software display, and a patch
to OrcaSlicer, so that sliced files carry the thumbnails Bambu printers need to skip a single object
mid-print.

## Running it

```sh
docker run -d --name orca-worker -p 3000:3000 \
  -v "$PWD/profiles:/data" \
  ghcr.io/antialias/slicer-balancer-worker:orca2.4.1
```

The image is x86_64 only. On an Apple Silicon Mac Docker runs it under emulation, which works
but slices several times slower.

**Profiles.** A slice needs a printer (machine), a process (preset) and one or more filament
profiles: OrcaSlicer's JSON, as its GUI exports them. A caller can upload them with each slice
(`printerProfile`, `presetProfile`, `filamentProfile`), or name ones kept in the worker's `/data`:

```
/data/printers/<name>.json     printer=<name>
/data/presets/<name>.json      preset=<name>
/data/filaments/<name>.json    filaments=<name>;<name>
```

The image ships no profiles. If several workers sit behind one balancer, give them the same
profiles, since a caller can't choose which worker slices its job.

**Settings** (environment):

| Variable | Default | |
|---|---|---|
| `DATA_PATH` | `/data` | Where named profiles are kept. |
| `JOB_TTL_S` | `900` | How long a finished job's result is kept for collection. |
| `ORCASLICER_PATH` | set by the image | The slicer's executable. |

It listens on port 3000. `GET /health` answers `{"ok": true, "orcaVersion": "2.4.1"}`.

## Building

```sh
./build.sh 2.4.1
```

This builds the afkfelix base from its source at a pinned commit, which downloads OrcaSlicer's
official Linux AppImage for that version, and then builds `Dockerfile` on top. The published images
are built this way by `.github/workflows/release.yml`.

Success is judged by the slicer's `result.json` (`return_code`) and the output files existing,
never by its exit code: the 2.4.1 CLI has been seen printing `run found error, return -3` and
still exiting 0.

## Skip-objects thumbnails

Bambu printers' **"skip objects"** feature (tap a part on the LCD mid-print to cancel just that part)
requires the sliced `.gcode.3mf` to carry `Metadata/top_N.png` + `Metadata/pick_N.png` — the LCD's
object map. `top_N.png` is what the user sees (flat, unlit filament colour); `pick_N.png` is the
hit-test mask: each object rendered flat in the colour `r,g,b = id & 0xFF, id>>8 & 0xFF, id>>16 & 0xFF`
where `id` is the object's `identify_id` from `Metadata/slice_info.config`. Without these PNGs the
printer refuses with "Skipping objects is not supported".

The OrcaSlicer CLI renders them via glfw/OpenGL and **silently skips the whole stage when
`glfwInit` fails** — which it always does headless. The image therefore ships **Xvfb** (Mesa
llvmpipe software GL; `start-with-xvfb.sh` is the container CMD) *plus* `patch-gl-thumbnails.js`,
which fixes four upstream CLI bugs (all still present on Orca master, so version bumps don't help;
each documented in the script): a nonexistent "OpenGL 3.4" context request, a `wxGetApp()`
null-deref segfault, and two never-set shader uniforms (`ban_light`, `volume_world_matrix`) that
lit/clipped the pick render and corrupted every object id.

**Verify a slice is skip-capable** (the invariants that took a full A/B to establish):

- `pick_1.png`'s distinct non-transparent colours decode to **exactly** the `identify_id` set in
  `slice_info.config` — no gradient/fringe colours (the render is single-sampled, blend off).
- `pick_1.png` and `top_1.png` cover the **same pixels** (any `top`-only pixels mean the stale
  `volume_world_matrix` discard is back).
- `M624`/`M625` markers and `; model label id:` in `plate_1.gcode` list the same ids.
- `plate_1.png` stays lit/anti-aliased (only `top`/`pick` are flat).
- `Metadata/model_settings.config` carries `<metadata key="pattern_bbox_file"
  value="Metadata/plate_N.json"/>` next to each plate's `pick_file` key. The printer's LCD
  resolves taps through the per-object bboxes in that json; GUI exports write the pointer but the
  CLI never does (it writes the json itself, just not the reference) — without it the LCD shows
  the object map but taps select nothing. This worker doesn't add it either, so a caller that
  wants tap-to-skip adds the pointer to the result itself.

Known cosmetic nondeterminism with GL enabled: the `; printing object ... id:<n>` klipper-style
*comment* ids are garbage (uninitialized reads in the GUI-less GL path) and the time estimate can
drift ±1s (shifts `M73` placement). Firmware reads neither — `M624` payloads, label ids, and the
actual toolpath are byte-identical run to run.

## OrcaSlicer 2.4 notes

- **2.4.x needs a manual filament map for single-nozzle multicolour.** 2.4.x rejects a two-colour
  slice on one nozzle in two ways: automatic filament grouping refuses both filaments (exit code
  156), and two filaments of the same colour crash the wipe-tower flush optimizer (exit code 139).
  A caller avoids both in the 3MF it sends: set `filament_map_mode="Manual"` and `filament_maps` on
  the `<plate>`, and give the filaments distinct `filament_colour`s in
  `Metadata/project_settings.config`. The colours only feed the flush optimizer; the printer still
  takes the real ones from its AMS.
- **A version change changes the output.** A new OrcaSlicer version writes its version string
  into the gcode and changes the time estimate, and can change the toolpath. Compare a real slice
  before moving a printer you rely on to a new version.

## Testing

```sh
uv run --no-project --with-requirements server/requirements.txt --with pytest --with httpx \
  python -m pytest tests
```

The tests replace OrcaSlicer with a small stub that behaves like the 2.4.1 CLI, so they need
neither Docker nor OrcaSlicer.

## Licence

AGPL-3.0 (`LICENSE`), unlike the rest of this repository, which is MIT. The image is built from
afkfelix/orca-slicer-api and contains [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer),
both AGPL-3.0, and `server/app.py` carries code ported from the afkfelix wrapper. The changes made
to OrcaSlicer's binary are all in `patch-gl-thumbnails.js`. The balancer itself only talks to
workers over HTTP.
