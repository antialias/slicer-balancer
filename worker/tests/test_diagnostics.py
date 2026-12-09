"""Failure diagnostics: a slicer crash's stderr and signal exit survive into the terminal event.

Moved from things-haunt-house's tests/test_orca_sidecar.py with the worker (2026-12-09).
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "server"))
import app as sidecar  # noqa: E402

def test_signal_crash_preserves_stderr_in_structured_terminal_event(tmp_path, monkeypatch):
    executable = tmp_path / "fake-orca"
    executable.write_text(
        "#!/bin/sh\n"
        "echo 'ConfigOptionVector::set_with_restore_2(): invalid size found' >&2\n"
        "kill -ABRT $$\n"
    )
    executable.chmod(0o755)
    monkeypatch.setenv("ORCASLICER_PATH", str(executable))

    workdir = tmp_path / "job"
    (workdir / "output").mkdir(parents=True)
    job = sidecar.SliceJob(id="j1", workdir=str(workdir), export_3mf=True)
    asyncio.run(sidecar._run_job(job, []))

    assert job.status == "failed"
    assert job.diagnostic["component"] == "slicer"
    assert job.diagnostic["exitCode"] == -6
    assert "invalid size found" in job.diagnostic["detail"]
    terminal = job.events[-1]
    assert terminal["stage"] == "failed"
    assert terminal["diagnostic"] == job.diagnostic
    assert "invalid size found" in terminal["error"]


def test_stream_capture_is_bounded_to_the_tail():
    async def run() -> str:
        reader = asyncio.StreamReader()
        reader.feed_data(b"prefix-" + b"x" * 100 + b"-useful-tail")
        reader.feed_eof()
        return await sidecar._read_stream_tail(reader, limit=24)

    captured = asyncio.run(run())
    assert len(captured.encode()) <= 24
    assert captured.endswith("-useful-tail")
    assert "prefix" not in captured
