#!/bin/bash
# Build the worker image: OrcaSlicer <VER> behind the worker API, with the GL-thumbnail patch.
#
# Step 1 builds the afkfelix/orca-slicer-api base from its source at a pinned commit (it downloads
# OrcaSlicer's official Linux AppImage for <VER>); step 2 builds this folder's Dockerfile on top.
# x86_64 only: patch-gl-thumbnails.js matches bytes of the x86_64 binary and fails the build on
# anything else.
#
# Usage:  ./build.sh <ORCA_VERSION>          e.g.  ./build.sh 2.4.1
# Env:    DOCKER=docker                       the docker binary
#         TAG=slicer-balancer-worker:orca<VER>   the image to produce
#         AFKFELIX_REF=<commit>               the upstream source to build the base from
set -euo pipefail

ORCA_VERSION="${1:?usage: build.sh <ORCA_VERSION>   e.g. build.sh 2.4.1}"
DOCKER="${DOCKER:-docker}"
TAG="${TAG:-slicer-balancer-worker:orca${ORCA_VERSION}}"
AFKFELIX_REF="${AFKFELIX_REF:-a820096356cc248561593c6ab349c7e5dd6c38cb}"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

BASE_TAG="orca-slicer-api:base-orca${ORCA_VERSION}"

echo "==> fetching afkfelix/orca-slicer-api source at ${AFKFELIX_REF}"
curl -fsSL "https://github.com/afkfelix/orca-slicer-api/archive/${AFKFELIX_REF}.tar.gz" \
  | tar xz -C "$WORK" --strip-components=1

echo "==> building base ${BASE_TAG} (downloads the OrcaSlicer ${ORCA_VERSION} AppImage)"
"$DOCKER" build --platform linux/amd64 --build-arg "ORCA_VERSION=${ORCA_VERSION}" -t "$BASE_TAG" "$WORK"

echo "==> building ${TAG}"
"$DOCKER" build --platform linux/amd64 --build-arg "BASE_IMAGE=${BASE_TAG}" -t "$TAG" "$HERE"

echo "==> done: ${TAG}"
