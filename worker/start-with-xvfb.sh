#!/bin/sh
# Launcher: software-GL X server + the worker's server (server/app.py).
#
# OrcaSlicer's CLI renders the plate/top/pick PNGs (the X1C's tap-to-skip object map rides in
# top_N.png/pick_N.png) via glfw/OpenGL and silently skips the whole thumbnail stage when
# glfwInit fails — which it always does headless. Xvfb + Mesa swrast give it a display.
#
# Deliberately NOT xvfb-run: its Xvfb-readiness handshake (`trap : USR1; wait`) relies on
# SIGUSR1 delivery to the shell, which is unreliable as container PID 1 — it hangs before ever
# launching the wrapped command. Starting Xvfb ourselves has no handshake to lose: Xvfb is up
# long before the first /slice arrives, and a not-yet-ready display only costs that slice its
# thumbnails (the CLI logs and continues).
set -eu
Xvfb :99 -screen 0 1280x1024x24 +extension GLX +render -noreset -nolisten tcp &
export DISPLAY=:99
exec /opt/sidecar-venv/bin/uvicorn --app-dir /app/server app:app --host 0.0.0.0 --port 3000
