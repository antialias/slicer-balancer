"""Tests for the worker's server (worker/server/app.py). Run: see worker/README.md, "Testing".

The real OrcaSlicer CLI is replaced by a stub executable (written per-test) that emulates the
observed 2.4.1 contract: progress goes to ``--logfile`` (NOT stdout), ``result.json`` lands in
``--outputdir`` on every run with ``sliced_plates[].warning_message`` carrying the physics
warnings, and the exit code is untrustworthy (the CLI has been seen exiting 0 on failures — so
the stub exits 0 even in the failure scenario, and the server must judge by result.json).
"""
from __future__ import annotations

import io
import json
import os
import stat
import sys
import zipfile

import pytest
from fastapi.testclient import TestClient

sys.path.insert(
    0, os.path.join(os.path.dirname(__file__), "..", "server")
)
import app as sidecar  # noqa: E402

CANTILEVER = ("It seems object Back cover has floating cantilever. "
              "Please re-orient the object or enable support generation.")


def _write_stub_cli(tmp_path, *, warning=None, fail=False):
    """A fake AppRun: parses --logfile/--outputdir/--export-3mf from argv, streams a few
    stage lines to the logfile, then writes outputs + result.json."""
    script = tmp_path / "fake-orca.py"
    runner = tmp_path / "fake-orca"
    script.write_text(f"""
import json, os, sys, zipfile

args = sys.argv[1:]
def val(flag):
    return args[args.index(flag) + 1] if flag in args else None

# Like the real CLI: an "OrcaSlicer-X.Y.Z:" banner on EVERY invocation (there is no
# --version flag — /health's version report parses this from a --help run).
print("OrcaSlicer-2.4.1: usage")
if "--help" in args:
    sys.exit(0)

outdir = val("--outputdir")
logfile = val("--logfile")
export_3mf = "--export-3mf" in args

with open(logfile, "w") as log:
    for line in (
        "cli mode, Current OrcaSlicer Version 2.4.1",
        "Will start to read model file now, file count :1",
        "before arrange, need_arrange=1, duplicate_count 0, filament_color_changed 0",
        "Need to slice for plate 1, total plate count 1 partplates!",
        "Slicing volumes... Resident memory: 88MB",
        "Generating walls... Resident memory: 149MB",
        "Exporting G-code... Resident memory: 227MB",
    ):
        log.write(line + chr(10))
        log.flush()

fail = {fail!r}
warning = {warning!r}
if not fail:
    gcode = "; total estimated time: 1h 5m 30s" + chr(10) + \\
            "; filament used [mm] = 1234.5" + chr(10) + "; filament used [g] = 17.5" + chr(10) + "G28" + chr(10)
    if export_3mf:
        with zipfile.ZipFile(os.path.join(outdir, "result.3mf"), "w") as z:
            z.writestr("Metadata/plate_1.gcode", gcode)
    else:
        with open(os.path.join(outdir, "plate_1.gcode"), "w") as f:
            f.write(gcode)
plate = {{"id": 1, "triangle_count": 3}}
if warning:
    plate["warning_message"] = warning
result = {{"error_string": "Slicing failed." if fail else "Success.",
           "return_code": 1 if fail else 0,
           "sliced_plates": [] if fail else [plate]}}
with open(os.path.join(outdir, "result.json"), "w") as f:
    json.dump(result, f)
sys.exit(0)  # the real CLI's exit code is untrustworthy; the server must not rely on it
""")
    runner.write_text(f"#!/bin/sh\nexec {sys.executable} {script} \"$@\"\n")
    runner.chmod(runner.stat().st_mode | stat.S_IEXEC)
    return str(runner)


@pytest.fixture(autouse=True)
def _clean_jobs():
    sidecar.JOBS.clear()
    sidecar._orca_version_cache = None
    yield
    for jid in list(sidecar.JOBS):
        sidecar._drop_job(jid)


def _submit(client, **fields):
    files = {"file": ("model.3mf", b"FAKE3MF", "model/3mf")}
    data = {"printer": "x1c-0.4", "preset": "0.20mm-standard",
            "filaments": "pla-basic", "plate": "1", "exportType": "3mf", **fields}
    r = client.post("/slice", data=data, files=files)
    assert r.status_code == 202, r.text
    return r.json()["jobId"]


def _drain_events(client, jid):
    events = []
    with client.websocket_connect(f"/slice/{jid}/events") as ws:
        while True:
            ev = ws.receive_json()
            events.append(ev)
            if ev["stage"] in ("done", "failed"):
                return events


def test_slice_job_success_events_report_and_result(tmp_path, monkeypatch):
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path, warning=CANTILEVER))
    monkeypatch.setenv("DATA_PATH", str(tmp_path))
    with TestClient(sidecar.app) as client:
        jid = _submit(client)
        events = _drain_events(client, jid)

        assert events[0] == {"stage": "queued"}
        details = [e.get("detail") for e in events if e["stage"] == "running"]
        # Stage lines parsed from the LOGFILE (the CLI's stdout is silent).
        assert "loading model" in details
        assert "slicing plate 1" in details
        assert "Generating walls" in details
        assert "Exporting G-code" in details

        terminal = events[-1]
        assert terminal["stage"] == "done"
        report = terminal["report"]
        assert report["warnings"] == [{"plate": 1, "message": CANTILEVER}]
        assert report["printTimeS"] == 3930      # 1h 5m 30s from the gcode inside the 3MF
        assert report["filamentG"] == 17.5

        # recovery snapshot matches
        snap = client.get(f"/slice/{jid}").json()
        assert snap["status"] == "done" and snap["report"] == report

        # artifact download
        res = client.get(f"/slice/{jid}/result")
        assert res.status_code == 200
        assert "result.3mf" in res.headers["content-disposition"]
        with zipfile.ZipFile(io.BytesIO(res.content)) as z:
            assert "Metadata/plate_1.gcode" in z.namelist()


def test_slice_job_failure_judged_by_result_json_not_exit_code(tmp_path, monkeypatch):
    # The stub exits 0 but writes return_code=1 / no outputs — the server must fail the job
    # (the real 2.4.1 CLI has been observed doing exactly this).
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path, fail=True))
    with TestClient(sidecar.app) as client:
        jid = _submit(client)
        terminal = _drain_events(client, jid)[-1]
        assert terminal["stage"] == "failed"
        assert "Slicing failed." in terminal["error"]
        assert client.get(f"/slice/{jid}/result").status_code == 409


def test_events_replay_for_late_subscriber(tmp_path, monkeypatch):
    # A consumer that connects after the job finished still gets the full history — this is
    # what makes a caller's single WS reconnect sufficient.
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path))
    with TestClient(sidecar.app) as client:
        jid = _submit(client)
        first = _drain_events(client, jid)
        second = _drain_events(client, jid)
        assert second == first
        assert second[-1]["stage"] == "done"


def test_unknown_job_ws_and_routes(tmp_path, monkeypatch):
    with TestClient(sidecar.app) as client:
        with client.websocket_connect("/slice/nope/events") as ws:
            assert ws.receive_json()["error"] == "unknown job"
        assert client.get("/slice/nope").status_code == 404
        assert client.get("/slice/nope/result").status_code == 404


def test_delete_job_frees_workdir(tmp_path, monkeypatch):
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path))
    with TestClient(sidecar.app) as client:
        jid = _submit(client)
        _drain_events(client, jid)
        workdir = sidecar.JOBS[jid].workdir
        assert os.path.isdir(workdir)
        assert client.delete(f"/slice/{jid}").status_code == 204
        assert jid not in sidecar.JOBS
        assert not os.path.isdir(workdir)


def test_ttl_reaps_terminal_jobs_lazily(tmp_path, monkeypatch):
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path))
    with TestClient(sidecar.app) as client:
        jid = _submit(client)
        _drain_events(client, jid)
        sidecar.JOBS[jid].finished -= sidecar.JOB_TTL_S + 1  # age it past the TTL
        client.get("/health")  # any request would do — reaping is lazy, no background sweeper
        _submit(client)        # the next request path reaps
        assert jid not in sidecar.JOBS


# ---- /health version report ---------------------------------------------------------------


def test_health_reports_orca_version_from_the_cli_banner(tmp_path, monkeypatch):
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path))
    with TestClient(sidecar.app) as client:
        assert client.get("/health").json() == {"ok": True, "orcaVersion": "2.4.1"}
        # Parsed once, then cached — a now-broken path must not change the report.
        monkeypatch.setenv("ORCASLICER_PATH", str(tmp_path / "gone"))
        assert client.get("/health").json()["orcaVersion"] == "2.4.1"


def test_health_reports_null_version_when_undetermined(tmp_path, monkeypatch):
    # No CLI configured, or a binary that can't run: /health stays ok (the server is up)
    # but reports the version honestly as unknown.
    monkeypatch.delenv("ORCASLICER_PATH", raising=False)
    with TestClient(sidecar.app) as client:
        assert client.get("/health").json() == {"ok": True, "orcaVersion": None}
    monkeypatch.setenv("ORCASLICER_PATH", str(tmp_path / "no-such-binary"))
    with TestClient(sidecar.app) as client:
        assert client.get("/health").json() == {"ok": True, "orcaVersion": None}


# ---- CLI argument recipe (behavior-compatible with the retired Node wrapper) ---------------


def test_build_cli_args_named_profiles():
    args = sidecar.build_cli_args(
        {"exportType": "3mf", "plate": "2", "printer": "x1c-0.4", "preset": "0.20mm-standard",
         "filaments": "pla-basic;petg-basic", "bedType": "Textured PEI Plate",
         "multicolorOnePlate": "true"},
        "/w/input", "/w/output", "/w/input/model.3mf", {}, "/data")
    assert args[:4] == ["--export-3mf", "result.3mf", "--slice", "2"]
    assert ["--load-settings",
            "/data/printers/x1c-0.4.json;/data/presets/0.20mm-standard.json"] == \
        args[args.index("--load-settings"):args.index("--load-settings") + 2]
    assert ["--load-filaments",
            "/data/filaments/pla-basic.json;/data/filaments/petg-basic.json"] == \
        args[args.index("--load-filaments"):args.index("--load-filaments") + 2]
    assert ["--curr-bed-type", "Textured PEI Plate"] == \
        args[args.index("--curr-bed-type"):args.index("--curr-bed-type") + 2]
    assert "--allow-multicolor-oneplate" in args
    assert "--allow-newer-file" in args
    assert args[-1] == "/w/input/model.3mf"
    assert ["--logfile", "/w/output/cli.log"] == \
        args[args.index("--logfile"):args.index("--logfile") + 2]


def test_build_cli_args_uploaded_profiles_and_empty_arrange():
    # Uploaded printer+preset win over named; arrange="" (a caller's False encoding) → 0.
    args = sidecar.build_cli_args(
        {"printer": "x1c-0.4", "preset": "0.20mm-standard", "arrange": "", "plate": "1"},
        "/w/input", "/w/output", "/w/input/m.3mf",
        {"printer": ["/w/input/printer.json"], "preset": ["/w/input/preset.json"],
         "filaments": ["/w/input/filament_0.json", "/w/input/filament_1.json"]},
        "/data")
    assert ["--arrange", "0"] == args[args.index("--arrange"):args.index("--arrange") + 2]
    assert ["--load-settings", "/w/input/printer.json;/w/input/preset.json"] == \
        args[args.index("--load-settings"):args.index("--load-settings") + 2]
    assert ["--load-filaments", "/w/input/filament_0.json;/w/input/filament_1.json"] == \
        args[args.index("--load-filaments"):args.index("--load-filaments") + 2]


def test_repeated_filament_profile_parts_land_in_order(tmp_path, monkeypatch):
    """Pins the upload contract callers depend on: repeated ``filamentProfile``
    multipart parts are written as ``filament_{i}.json`` in SUBMISSION order (form.getlist),
    regardless of the parts' own filenames — Orca's 1-based filament indices track that
    order, so a reorder here would silently remap materials."""
    monkeypatch.setenv("ORCASLICER_PATH", _write_stub_cli(tmp_path))
    monkeypatch.setenv("DATA_PATH", str(tmp_path))
    with TestClient(sidecar.app) as client:
        r = client.post(
            "/slice",
            data={"printer": "x1c-0.4", "preset": "0.20mm-standard",
                  "filaments": "pla-basic;petg-basic", "plate": "1", "exportType": "3mf"},
            files=[
                ("file", ("model.3mf", b"FAKE3MF", "model/3mf")),
                ("filamentProfile", ("z-last-alphabetically.json", b'{"first": true}',
                                     "application/json")),
                ("filamentProfile", ("a-first-alphabetically.json", b'{"second": true}',
                                     "application/json")),
            ],
        )
        assert r.status_code == 202, r.text
        jid = r.json()["jobId"]
        assert _drain_events(client, jid)[-1]["stage"] == "done"
        input_dir = os.path.join(sidecar.JOBS[jid].workdir, "input")
        with open(os.path.join(input_dir, "filament_0.json"), "rb") as f:
            assert f.read() == b'{"first": true}'
        with open(os.path.join(input_dir, "filament_1.json"), "rb") as f:
            assert f.read() == b'{"second": true}'


def test_parse_gcode_metadata():
    content = ("; total estimated time: 1d 2h 3m 4s\n"
               "; filament used [mm] = 1234.5\n; filament used [g] = 17.5\n")
    assert sidecar.parse_gcode_metadata(content) == {
        "printTimeS": 93784, "filamentG": 17.5, "filamentMm": 1234.5}
    alt = "; estimated printing time (normal mode) = 5m 6s\n"
    assert sidecar.parse_gcode_metadata(alt)["printTimeS"] == 306
    assert sidecar.parse_gcode_metadata("")["printTimeS"] == 0


# ---- profiles CRUD (port of the upstream wrapper's /profiles) -------------------------------


def test_profiles_crud_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_PATH", str(tmp_path))
    with TestClient(sidecar.app) as client:
        assert client.get("/profiles/filaments").json() == []
        r = client.post("/profiles/filaments", data={"name": "pla-basic"},
                        files={"file": ("f.json", json.dumps({"nozzle_temperature": ["220"]}),
                                        "application/json")})
        assert r.status_code == 201 and r.json() == {"name": "pla-basic"}
        assert client.get("/profiles/filaments").json() == ["pla-basic"]
        assert client.get("/profiles/filaments/pla-basic").json() == {
            "nozzle_temperature": ["220"]}
        assert client.delete("/profiles/filaments/pla-basic").status_code == 204
        assert client.get("/profiles/filaments").json() == []


def test_profiles_rejects_bad_category_and_path_shaped_names(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_PATH", str(tmp_path))
    with TestClient(sidecar.app) as client:
        assert client.get("/profiles/nonsense").status_code == 400
        # stock names with dots/dashes are valid (upstream's [a-zA-Z0-9]+ would reject its own
        # pla-basic/x1c-0.4); anything path-shaped is not
        assert client.get("/profiles/printers/x1c-0.4").status_code in (200, 500)  # name ok
        # the router 404s an encoded slash before our validation; both are safe rejections
        assert client.get("/profiles/filaments/..%2Fescape").status_code in (400, 404)
        assert client.get("/profiles/filaments/.hidden").status_code == 400
