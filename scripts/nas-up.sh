#!/bin/sh
# Runs ON THE NAS, in /volume1/docker/slicer-balancer: scripts/deploy-nas.sh copies it there and
# runs `sh nas-up.sh <image>`. Pulls, starts the service and waits for it to be healthy.
#
# The work runs detached (setsid + nohup, output to nas-up.log): if the deploy step is cancelled
# mid-way (a newer push cancels the running pipeline), its ssh session dies but this carries on to
# the end, so a handover is never left half done. The foreground only waits and prints the log.
#
# The handover from THH (2026-12-09). Until this repo existed the balancer was THH's container
# `things-slicer-dispatch`, holding the name orca-slicer. While that container exists it is
# stopped, its job store copied here afresh (a job it held is picked up again from the copy, as
# after any restart), and this service started in its place. Once this one is healthy the old
# container is removed; else this one is taken down and the old one started again as it was.
# When the old container is gone, this is a plain `compose up`.
set -eu

DOCKER=/usr/local/bin/docker
DIR=/volume1/docker/slicer-balancer
IMAGE=$1
OLD=things-slicer-dispatch
OLD_DATA=/volume1/docker/things-haunt-house/slicer-dispatch
cd "$DIR"

if [ "${NAS_UP_DETACHED:-}" != 1 ]; then
  # One run at a time. The detached run inherits the lock, so it is held until the work ends even
  # if this foreground is gone.
  exec 9> "$DIR/nas-up.lock"
  flock -w 600 9 || { echo "nas-up: another run still holds the lock"; exit 1; }
  : > nas-up.log
  NAS_UP_DETACHED=1 setsid -w nohup sh "$DIR/nas-up.sh" "$IMAGE" >> nas-up.log 2>&1 < /dev/null &
  pid=$!
  rc=0
  wait "$pid" || rc=$?
  cat nas-up.log
  exit "$rc"
fi

# Nothing here may read stdin.
compose() { "$DOCKER" compose --env-file .env --env-file .env.image "$@" < /dev/null; }
healthy() {
  i=0
  while [ "$i" -lt 30 ]; do
    [ "$("$DOCKER" inspect -f '{{.State.Health.Status}}' slicer-balancer 2>/dev/null)" = healthy ] && return 0
    i=$((i + 1))
    sleep 2
  done
  return 1
}

echo "nas-up: $(date '+%F %T') $IMAGE"
mkdir -p data
touch .env
compose pull

if "$DOCKER" inspect "$OLD" > /dev/null 2>&1; then
  echo "handover: stopping $OLD and taking over orca-slicer"
  "$DOCKER" stop -t 30 "$OLD"
  # Always a fresh copy: anything already here is from an earlier attempt that was rolled back.
  "$DOCKER" run --rm --entrypoint sh -v "$OLD_DATA:/old:ro" -v "$DIR/data:/new" "$IMAGE" \
    -c 'find /new -mindepth 1 -delete && cp -a /old/. /new/' < /dev/null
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
echo "nas-up: ok"
