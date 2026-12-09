#!/bin/sh
# Runs ON THE NAS, in /volume1/docker/slicer-balancer, piped over ssh by scripts/deploy-nas.sh.
# Arg: the image just pushed. Pulls, starts the service and waits for it to be healthy.
#
# The handover from THH (2026-12-09). Until this repo existed the balancer was THH's container
# `things-slicer-dispatch`, holding the name orca-slicer. If that container is still there, it is
# stopped, its job store copied here (a job it held is picked up again from the copy, as after any
# restart), and this service started in its place; once this one is healthy the old container is
# removed, else it is put back as it was. When it is gone, this is a plain `compose up`.
set -eu

DOCKER=/usr/local/bin/docker
DIR=/volume1/docker/slicer-balancer
IMAGE=$1
OLD=things-slicer-dispatch
OLD_DATA=/volume1/docker/things-haunt-house/slicer-dispatch

cd "$DIR"
# Nothing here may read stdin: this script itself arrives on it (sh -s).
compose() { "$DOCKER" compose --env-file .env --env-file .env.image "$@" </dev/null; }
healthy() {
  i=0
  while [ "$i" -lt 30 ]; do
    [ "$("$DOCKER" inspect -f '{{.State.Health.Status}}' slicer-balancer 2>/dev/null)" = healthy ] && return 0
    i=$((i + 1))
    sleep 2
  done
  return 1
}

mkdir -p data
touch .env
compose pull

if "$DOCKER" inspect "$OLD" >/dev/null 2>&1; then
  echo "handover: stopping $OLD and taking over orca-slicer"
  "$DOCKER" stop -t 30 "$OLD"
  if [ ! -e data/dispatch.sqlite ]; then
    "$DOCKER" run --rm --entrypoint sh -v "$OLD_DATA:/old:ro" -v "$DIR/data:/new" "$IMAGE" -c 'cp -a /old/. /new/' </dev/null
  fi
  if compose up -d --remove-orphans && healthy; then
    "$DOCKER" rm "$OLD"
    echo "handover done: $OLD removed, slicer-balancer is orca-slicer"
  else
    echo "handover FAILED: slicer-balancer is not healthy; putting $OLD back"
    compose down || true
    "$DOCKER" start "$OLD"
    exit 1
  fi
else
  compose up -d --remove-orphans
  healthy || { echo "slicer-balancer is not healthy"; exit 1; }
fi
"$DOCKER" ps --filter name=slicer-balancer --format '{{.Names}} {{.Image}} {{.Status}}'
