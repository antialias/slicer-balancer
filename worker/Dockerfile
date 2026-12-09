# The slicer-balancer worker image: OrcaSlicer's CLI behind the worker API (docs/worker-api.md).
#
# The upstream afkfelix/orca-slicer-api image is the BASE, used only for its OrcaSlicer AppImage and
# runtime libraries; its Node HTTP wrapper stays on disk unused, replaced by server/app.py (async
# slice jobs, a WebSocket event stream carrying the CLI's physics warnings). The one change to an
# upstream artifact is patch-gl-thumbnails.js, which patches the orca-slicer BINARY so headless
# thumbnail rendering works (README.md, "Skip-objects thumbnails").
#
# Build it with build.sh, which builds the base from afkfelix's source for the Orca version you
# name and then this layer on top:  ./build.sh 2.4.1
ARG BASE_IMAGE=orca-slicer-api:base-orca2.4.1
FROM ${BASE_IMAGE}

# OrcaSlicer 2.4.x's AppImage links several libs that 2.3.1 did not — and GL/X11 libs are NOT bundled
# inside an AppImage (they must match the host) nor in afkfelix's base apt list. Without them the
# headless CLI dies at "error while loading shared libraries: <lib>". The full NEEDED-but-missing set
# (from `ldd .../bin/orca-slicer | grep "not found"` on the base — verified identical on 2.4.1) is:
#   libOpenGL.so.0 → libopengl0   (2.4.x links the libglvnd split; 2.3.1 linked libGL.so.1, present)
#   libSM.so.6     → libsm6       (X11 session management)
#   libICE.so.6    → libice6
#   libGLU.so.1    → libglu1-mesa (GL utility)
#   libmspack.so.0 → libmspack0   (CAB/compression)
# Xvfb: Bambu's "skip objects" feature needs the sliced 3MF to carry Metadata/top_N.png +
# pick_N.png; the CLI renders them via glfw/OpenGL and silently skips the whole thumbnail stage
# when glfwInit fails — which it always does headless. Xvfb + Mesa swrast (already present) give
# it a software-GL X server; see start-with-xvfb.sh for why we don't use xvfb-run.
# python3: runs our server.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libopengl0 libsm6 libice6 libglu1-mesa libmspack0 xvfb \
        python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

# A display alone is not enough: four upstream Orca CLI bugs (still present on master) break or
# corrupt the thumbnail stage — a bogus GL version request, a wxApp null-deref segfault, and two
# never-set shader uniforms that corrupt the pick_N.png object ids the printer hit-tests against.
# patch-gl-thumbnails.js documents and byte/text-patches all four, failing the build loudly if
# any pattern doesn't match the binary. (Node is still present in the base image, so the patch
# tool keeps working even though the Node server no longer runs.)
COPY patch-gl-thumbnails.js /tmp/patch-gl-thumbnails.js
RUN node /tmp/patch-gl-thumbnails.js /app/squashfs-root/bin/orca-slicer && rm /tmp/patch-gl-thumbnails.js

# Our server replaces the base image's Node wrapper (which stays on disk, unused).
RUN python3 -m venv /opt/sidecar-venv
COPY server/requirements.txt /app/server/requirements.txt
RUN /opt/sidecar-venv/bin/pip install --no-cache-dir -r /app/server/requirements.txt
COPY server/app.py /app/server/app.py

COPY start-with-xvfb.sh /usr/local/bin/start-with-xvfb.sh
RUN chmod +x /usr/local/bin/start-with-xvfb.sh
LABEL org.opencontainers.image.source="https://github.com/antialias/slicer-balancer" \
      org.opencontainers.image.description="An OrcaSlicer worker for slicer-balancer" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
CMD ["/usr/local/bin/start-with-xvfb.sh"]
