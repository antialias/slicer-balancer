"""The slicer-balancer worker: an OrcaSlicer CLI behind an async job API with a WebSocket event
stream (written down in ``docs/worker-api.md``).

Replaces the afkfelix/orca-slicer-api Node wrapper. The image still ships the real OrcaSlicer
AppImage + Xvfb + the binary GL-thumbnail patch; only the HTTP layer in front of the CLI is ours.

API:

* ``POST /slice`` — multipart, same field/file contract as the old wrapper (``file``, optional
  ``printerProfile``/``presetProfile``/``filamentProfile[]`` uploads; ``printer``/``preset``/
  ``filaments``/``plate``/``exportType``/``arrange``/``orient``/``bedType``/
  ``multicolorOnePlate`` fields). Returns ``202 {"jobId": …}`` immediately.
* ``WS /slice/{id}/events`` — pushes every job event from the beginning (replay + live), one
  JSON object per message: ``{"stage": …, "detail": …}`` progress events (parsed live from the
  CLI's logfile — Orca's status-callback lines go to its log, NOT stdout), then exactly one
  terminal event ``{"stage": "done", "report": {…}}`` or ``{"stage": "failed", "error": …,
  "diagnostic": {…}, "report": {…}|null}``, after which the socket closes. The bounded,
  structured diagnostic preserves the CLI exit code and the most useful stderr/log detail;
  consumers never have to parse an opaque process-status sentence. The report carries the physics
  ``warnings`` from ``result.json`` (``sliced_plates[].warning_message`` — the strings Orca's
  GUI pops up) plus print time / filament use parsed from the sliced gcode.
* ``GET /slice/{id}`` — status snapshot (reconnect recovery only; nothing polls this).
* ``GET /slice/{id}/result`` — the sliced artifact (single file as-is; multiple zipped).
* ``DELETE /slice/{id}`` — free the job now (jobs also expire ``JOB_TTL_S`` after terminal,
  reaped lazily on the next request — deliberately no background sweeper).

Success is judged by ``result.json`` (``return_code == 0``) plus the expected output files —
NEVER by the process exit code: the 2.4.1 CLI has been observed printing ``run found error,
return -3, exit...`` and still exiting 0.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from dataclasses import dataclass, field

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response

logger = logging.getLogger("sidecar")

JOB_TTL_S = float(os.environ.get("JOB_TTL_S", "900"))  # reap terminal jobs after 15 min
# Orca's status-callback stages log as "<Stage>... Resident memory: …"; a few load/arrange/
# thumbnail phases have their own shapes. Ordered: first match wins.
_STAGE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^Will start to read model file"), "loading model"),
    (re.compile(r"^before arrange, need_arrange"), "arranging"),
    (re.compile(r"^Need to slice for plate (?P<n>\d+)"), "slicing plate {n}"),
    (re.compile(r"^(?P<txt>[A-Z][^.]{2,60})\.\.\."), "{txt}"),  # Slicing volumes / Generating walls / Exporting G-code / …
    (re.compile(r"^thumbnails stage:"), "rendering thumbnails"),
    (re.compile(r"^export_gcode finished"), "finishing"),
)
_WARNING_LINE_RE = re.compile(
    r"^plate (?P<plate>\d+): found (?P<sev>\w+) slicing warnings: (?P<msg>.+)$"
)
# The CLI has no --version flag; every invocation (including --help) prints an
# "OrcaSlicer-X.Y.Z:" banner instead. /health reports the parsed version, so a caller (or the
# balancer's SLICER_EXPECTED_ORCA_VERSION) can tell when a worker runs a different Orca.
_VERSION_BANNER_RE = re.compile(r"OrcaSlicer-(\d+\.\d+\.\d+)")


@dataclass
class SliceJob:
    id: str
    workdir: str
    export_3mf: bool
    status: str = "queued"  # queued | running | done | failed
    stage: str | None = None
    events: list[dict] = field(default_factory=list)
    report: dict | None = None
    error: str | None = None
    diagnostic: dict | None = None
    outputs: list[str] = field(default_factory=list)
    created: float = field(default_factory=time.monotonic)
    finished: float | None = None
    cond: asyncio.Condition = field(default_factory=asyncio.Condition)
    task: asyncio.Task | None = None

    @property
    def terminal(self) -> bool:
        return self.status in ("done", "failed")


JOBS: dict[str, SliceJob] = {}


def _reap_expired() -> None:
    """Drop terminal jobs older than JOB_TTL_S. Called lazily from request handlers —
    no background loop; an idle server holds at most the last burst's workdirs."""
    now = time.monotonic()
    for jid in [j.id for j in JOBS.values() if j.terminal and j.finished
                and now - j.finished > JOB_TTL_S]:
        _drop_job(jid)


def _drop_job(jid: str) -> None:
    job = JOBS.pop(jid, None)
    if job:
        shutil.rmtree(job.workdir, ignore_errors=True)


async def _emit(job: SliceJob, event: dict) -> None:
    async with job.cond:
        job.events.append(event)
        job.cond.notify_all()


async def _set_stage(job: SliceJob, stage: str, detail: str | None = None) -> None:
    job.stage = stage
    await _emit(job, {"stage": stage, **({"detail": detail} if detail else {})})


# ---------------------------------------------------------------- CLI invocation

def build_cli_args(form: dict[str, str], input_dir: str, output_dir: str,
                   in_path: str, uploaded: dict[str, list[str]], data_path: str) -> list[str]:
    """The exact argument recipe of the old upstream wrapper (behaviour-compatible, so callers
    written for it keep working), plus ``--logfile`` so progress streams to a known path."""
    args: list[str] = []
    if form.get("exportType") == "3mf":
        args += ["--export-3mf", "result.3mf"]
    args += ["--slice", form.get("plate") or "1"]
    if "arrange" in form:
        args += ["--arrange", "1" if form["arrange"] else "0"]
    if "orient" in form:
        args += ["--orient", "1" if form["orient"] else "0"]
    if uploaded.get("printer") and uploaded.get("preset"):
        args += ["--load-settings", f"{input_dir}/printer.json;{input_dir}/preset.json"]
    elif form.get("printer") and form.get("preset"):
        args += ["--load-settings",
                 f"{data_path}/printers/{form['printer']}.json;{data_path}/presets/{form['preset']}.json"]
    filament_files = uploaded.get("filaments") or [
        f"{data_path}/filaments/{n.strip()}.json"
        for n in re.split(r"[;,]", form.get("filaments", "")) if n.strip()
    ]
    if filament_files:
        args += ["--load-filaments", ";".join(filament_files)]
    if form.get("bedType"):
        args += ["--curr-bed-type", form["bedType"]]
    if form.get("multicolorOnePlate"):
        args += ["--allow-multicolor-oneplate"]
    args += ["--allow-newer-file", "--debug", "3",
             "--logfile", os.path.join(output_dir, "cli.log"),
             "--outputdir", output_dir, in_path]
    return args


async def _follow_log(job: SliceJob, log_path: str, proc: asyncio.subprocess.Process) -> None:
    """Tail the CLI's logfile while it runs, translating known lines into stage events.
    Warnings stream live too (``plate N: found NON_CRITICAL slicing warnings: …``) but the
    authoritative warning set for the report still comes from result.json at the end."""
    pos = 0
    buf = ""
    last_stage = None
    while True:
        done = proc.returncode is not None
        try:
            with open(log_path, "r", errors="replace") as f:
                f.seek(pos)
                chunk = f.read()
                pos = f.tell()
        except OSError:
            chunk = ""
        buf += chunk
        *lines, buf = buf.split("\n")
        for line in lines:
            for pat, fmt in _STAGE_PATTERNS:
                m = pat.match(line)
                if m:
                    stage = fmt.format(**m.groupdict())
                    if stage != last_stage:
                        last_stage = stage
                        await _set_stage(job, "running", stage)
                    break
        if done:
            return
        await asyncio.sleep(0.2)


def _read_result_json(output_dir: str) -> dict | None:
    try:
        with open(os.path.join(output_dir, "result.json"), "r") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _warnings_from_result(result: dict | None) -> list[dict]:
    out = []
    for p in (result or {}).get("sliced_plates") or []:
        if isinstance(p, dict) and p.get("warning_message"):
            out.append({"plate": p.get("id"), "message": str(p["warning_message"])})
    return out


# ---------------------------------------------------------------- gcode metadata

_TIME_RE = re.compile(
    r"total estimated time:\s*(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?", re.I)
_ALT_TIME_RE = re.compile(
    r"; estimated printing time \(normal mode\) = \s*(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?", re.I)
_FILAMENT_MM_RE = re.compile(r"; filament used \[mm\] = \s*(\d+(?:\.\d+)?)")
_FILAMENT_G_RE = re.compile(r"; filament used \[g\] = \s*(\d+(?:\.\d+)?)")


def parse_gcode_metadata(content: str) -> dict:
    """Print time (s) + filament use from gcode comments — port of the old wrapper's parser."""
    t = _TIME_RE.search(content) or _ALT_TIME_RE.search(content)
    d, h, m, s = ((int(g or 0) for g in t.groups()) if t else (0, 0, 0, 0))
    mm = _FILAMENT_MM_RE.search(content)
    g = _FILAMENT_G_RE.search(content)
    return {
        "printTimeS": d * 86400 + h * 3600 + m * 60 + s,
        "filamentG": float(g.group(1)) if g else 0.0,
        "filamentMm": float(mm.group(1)) if mm else 0.0,
    }


def metadata_for_outputs(paths: list[str]) -> dict:
    total = {"printTimeS": 0, "filamentG": 0.0, "filamentMm": 0.0}
    for p in paths:
        contents: list[str] = []
        if p.endswith(".gcode"):
            try:
                with open(p, "r", errors="replace") as f:
                    contents.append(f.read())
            except OSError:
                continue
        elif p.endswith(".3mf"):
            try:
                with zipfile.ZipFile(p) as z:
                    contents += [z.read(n).decode("utf-8", "replace")
                                 for n in z.namelist() if n.endswith(".gcode")]
            except (OSError, zipfile.BadZipFile):
                continue
        for c in contents:
            meta = parse_gcode_metadata(c)
            for k in total:
                total[k] += meta[k]
    return total


# ---------------------------------------------------------------- job runner

async def _run_job(job: SliceJob, args: list[str]) -> None:
    output_dir = os.path.join(job.workdir, "output")
    log_path = os.path.join(output_dir, "cli.log")
    orca = os.environ.get("ORCASLICER_PATH")
    try:
        if not orca:
            raise RuntimeError("ORCASLICER_PATH is not configured on the sidecar")
        job.status = "running"
        await _set_stage(job, "running", "starting slicer")
        proc = await asyncio.create_subprocess_exec(
            orca, *args, cwd=job.workdir,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        stdout_task = asyncio.create_task(_read_stream_tail(proc.stdout))
        stderr_task = asyncio.create_task(_read_stream_tail(proc.stderr))
        follower = asyncio.create_task(_follow_log(job, log_path, proc))
        rc = await proc.wait()
        await follower
        stdout_text, stderr_text = await asyncio.gather(stdout_task, stderr_task)

        result = _read_result_json(output_dir)
        ext = ".3mf" if job.export_3mf else ".gcode"
        outputs = sorted(
            os.path.join(output_dir, f) for f in os.listdir(output_dir)
            if f.lower().endswith(ext))
        # result.json is the truth; the CLI has been seen exiting 0 on failures.
        ok = result is not None and result.get("return_code") == 0 and outputs
        if not ok:
            log_tail = _log_tail(log_path)
            result_error = str((result or {}).get("error_string") or "").strip()
            detail = _best_failure_detail(result_error, stderr_text, stdout_text, log_tail)
            job.diagnostic = {
                "component": "slicer",
                "exitCode": rc,
                "detail": detail or "no result.json / no output produced",
                **({"resultError": result_error} if result_error else {}),
                **({"stderr": stderr_text} if stderr_text else {}),
                **({"stdout": stdout_text} if stdout_text else {}),
                **({"logTail": log_tail} if log_tail else {}),
            }
            raise RuntimeError(
                f"slicer failed (exit {rc}): {detail or 'no result.json / no output produced'}")

        job.outputs = outputs
        job.report = {
            "warnings": _warnings_from_result(result),
            **metadata_for_outputs(outputs),
        }
        job.status = "done"
        job.finished = time.monotonic()
        await _emit(job, {"stage": "done", "report": job.report})
    except Exception as exc:  # terminal failure event — the WS consumer must always get one
        logger.exception("slice job %s failed", job.id)
        job.error = str(exc)
        job.report = {"warnings": _warnings_from_result(_read_result_json(output_dir)),
                      } if os.path.isdir(output_dir) else None
        job.status = "failed"
        job.finished = time.monotonic()
        if job.diagnostic is None:
            job.diagnostic = {"component": "slicer", "detail": job.error[:2000]}
        await _emit(job, {
            "stage": "failed",
            "error": job.error,
            "diagnostic": job.diagnostic,
            "report": job.report,
        })


async def _read_stream_tail(
    stream: asyncio.StreamReader | None, limit: int = 16_384
) -> str:
    """Drain a subprocess stream without deadlocking and retain only a bounded tail."""
    if stream is None:
        return ""
    tail = bytearray()
    while chunk := await stream.read(4096):
        tail.extend(chunk)
        if len(tail) > limit:
            del tail[:-limit]
    return bytes(tail).decode("utf-8", "replace").strip()


def _best_failure_detail(*candidates: str) -> str:
    """Choose the most specific bounded CLI explanation, preserving result prose first."""
    useful = [text.strip() for text in candidates if text and text.strip()]
    if not useful:
        return ""
    first = useful[0]
    for candidate in useful[1:]:
        if candidate not in first and first not in candidate:
            first = f"{first} | {candidate}"
    return first[-4000:]


def _log_tail(log_path: str, n: int = 5) -> str:
    try:
        with open(log_path, "r", errors="replace") as f:
            return " | ".join(line.strip() for line in f.readlines()[-n:] if line.strip())
    except OSError:
        return ""


# ---------------------------------------------------------------- HTTP surface

app = FastAPI(title="orca-slicer sidecar")


@app.post("/slice", status_code=202)
async def submit_slice(request: Request):
    _reap_expired()
    form = await request.form()
    model = form.get("file")
    if model is None or isinstance(model, str):
        return JSONResponse({"message": "Model file is required for slicing"}, status_code=400)

    workdir = tempfile.mkdtemp(prefix="slice-")
    input_dir = os.path.join(workdir, "input")
    output_dir = os.path.join(workdir, "output")
    os.makedirs(input_dir)
    os.makedirs(output_dir)
    in_path = os.path.join(input_dir, os.path.basename(model.filename or "model.3mf"))
    with open(in_path, "wb") as f:
        f.write(await model.read())

    uploaded: dict[str, list[str]] = {}
    printer_up = form.get("printerProfile")
    preset_up = form.get("presetProfile")
    if printer_up is not None and not isinstance(printer_up, str) \
            and preset_up is not None and not isinstance(preset_up, str):
        for name, part in (("printer.json", printer_up), ("preset.json", preset_up)):
            with open(os.path.join(input_dir, name), "wb") as f:
                f.write(await part.read())
        uploaded["printer"] = [os.path.join(input_dir, "printer.json")]
        uploaded["preset"] = [os.path.join(input_dir, "preset.json")]
    filament_ups = [p for p in form.getlist("filamentProfile") if not isinstance(p, str)]
    if filament_ups:
        paths = []
        for i, part in enumerate(filament_ups):
            p = os.path.join(input_dir, f"filament_{i}.json")
            with open(p, "wb") as f:
                f.write(await part.read())
            paths.append(p)
        uploaded["filaments"] = paths

    fields = {k: v for k, v in form.items() if isinstance(v, str)}
    args = build_cli_args(fields, input_dir, output_dir, in_path, uploaded,
                          os.environ.get("DATA_PATH", "/data"))
    job = SliceJob(id=uuid.uuid4().hex, workdir=workdir,
                   export_3mf=fields.get("exportType") == "3mf")
    JOBS[job.id] = job
    await _emit(job, {"stage": "queued"})
    job.task = asyncio.create_task(_run_job(job, args))
    return {"jobId": job.id}


@app.websocket("/slice/{jid}/events")
async def slice_events(ws: WebSocket, jid: str):
    await ws.accept()
    job = JOBS.get(jid)
    if job is None:
        await ws.send_json({"stage": "failed", "error": "unknown job", "report": None})
        await ws.close()
        return
    i = 0
    try:
        while True:
            async with job.cond:
                while i >= len(job.events):
                    await job.cond.wait()
                pending = job.events[i:]
                i = len(job.events)
            for ev in pending:
                await ws.send_json(ev)
                if ev["stage"] in ("done", "failed"):
                    await ws.close()
                    return
    except WebSocketDisconnect:
        pass


@app.get("/slice/{jid}")
async def slice_status(jid: str):
    _reap_expired()
    job = JOBS.get(jid)
    if job is None:
        return JSONResponse({"message": "unknown job"}, status_code=404)
    return {"status": job.status, "stage": job.stage,
            "report": job.report, "error": job.error, "diagnostic": job.diagnostic}


@app.get("/slice/{jid}/result")
async def slice_result(jid: str):
    _reap_expired()
    job = JOBS.get(jid)
    if job is None:
        return JSONResponse({"message": "unknown job"}, status_code=404)
    if job.status != "done":
        return JSONResponse({"message": f"job is {job.status}, not done"}, status_code=409)
    if len(job.outputs) == 1:
        p = job.outputs[0]
        return FileResponse(p, filename=os.path.basename(p),
                            media_type="application/octet-stream")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in job.outputs:
            z.write(p, os.path.basename(p))
    return Response(buf.getvalue(), media_type="application/zip",
                    headers={"Content-Disposition": 'attachment; filename="result.zip"'})


@app.delete("/slice/{jid}", status_code=204)
async def slice_delete(jid: str):
    _reap_expired()
    job = JOBS.get(jid)
    if job and job.task and not job.task.done():
        job.task.cancel()
    _drop_job(jid)
    return Response(status_code=204)


_orca_version_cache: str | None = None


async def _orca_version() -> str | None:
    """The pinned CLI's version, from its banner (parsed once, then cached). None when it
    can't be determined — ORCASLICER_PATH unset, binary broken, or a banner this parser
    doesn't recognize; /health reports that honestly rather than guessing."""
    global _orca_version_cache
    if _orca_version_cache is not None:
        return _orca_version_cache
    orca = os.environ.get("ORCASLICER_PATH")
    if not orca:
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            orca, "--help",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=20.0)
        except asyncio.TimeoutError:
            proc.kill()
            return None
    except OSError:
        return None
    m = _VERSION_BANNER_RE.search(out.decode("utf-8", "replace"))
    if m:
        _orca_version_cache = m.group(1)
    return _orca_version_cache


@app.get("/health")
async def health():
    return {"ok": True, "orcaVersion": await _orca_version()}


# ------------------------------------------------------- profiles (flat-file CRUD over DATA_PATH)
# Port of the upstream wrapper's /profiles routes (a caller can read a bundled profile back,
# e.g. ``GET /profiles/filaments/{id}``). Upstream validated names as [a-zA-Z0-9]+,
# which would reject its own stock profile names (``pla-basic``, ``x1c-0.4``); we allow the
# dot/dash/underscore those need while still refusing anything path-shaped.

_CATEGORIES = ("printers", "presets", "filaments")
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _profile_path(category: str, name: str) -> str | None:
    if category not in _CATEGORIES or not _NAME_RE.match(name):
        return None
    return os.path.join(os.environ.get("DATA_PATH", "/data"), category, f"{name}.json")


@app.get("/profiles/{category}")
async def list_profiles(category: str):
    if category not in _CATEGORIES:
        return JSONResponse({"message": "Invalid or missing category"}, status_code=400)
    d = os.path.join(os.environ.get("DATA_PATH", "/data"), category)
    try:
        names = sorted(f[:-5] for f in os.listdir(d) if f.endswith(".json"))
    except OSError:
        names = []
    return names


@app.get("/profiles/{category}/{name}")
async def get_profile(category: str, name: str):
    p = _profile_path(category, name)
    if p is None:
        return JSONResponse({"message": "Invalid category or name"}, status_code=400)
    try:
        with open(p, "r") as f:
            return json.load(f)
    except (OSError, ValueError):
        return JSONResponse({"message": "Failed to read setting"}, status_code=500)


@app.post("/profiles/{category}", status_code=201)
async def save_profile(category: str, request: Request):
    form = await request.form()
    name = form.get("name")
    part = form.get("file")
    if not isinstance(name, str) or part is None or isinstance(part, str):
        return JSONResponse({"message": "name and file are required"}, status_code=400)
    p = _profile_path(category, name)
    if p is None:
        return JSONResponse({"message": "Invalid category or name"}, status_code=400)
    try:
        content = json.loads((await part.read()).decode("utf-8"))
    except ValueError:
        return JSONResponse({"message": "file must be JSON"}, status_code=400)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f:
        json.dump(content, f, indent=2)
    return {"name": name}


@app.delete("/profiles/{category}/{name}", status_code=204)
async def delete_profile(category: str, name: str):
    p = _profile_path(category, name)
    if p is None:
        return JSONResponse({"message": "Invalid category or name"}, status_code=400)
    try:
        os.unlink(p)
    except OSError:
        pass
    return Response(status_code=204)
