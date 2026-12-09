#!/bin/sh
# Runs ON THE NAS, in /volume1/docker/slicer-balancer: deploy/house/deploy-nas.sh copies it there and
# runs `sh nas-up.sh <image>`. Pulls, starts the service and waits for it to be healthy.
#
# The work runs detached (setsid + nohup, output to nas-up.log): if the deploy step is cancelled
# mid-way (a newer push cancels the running pipeline), its ssh session dies but this carries on to
# the end, so a deploy is never left half done. The foreground only waits and prints the log.
set -eu

DOCKER=/usr/local/bin/docker
DIR=/volume1/docker/slicer-balancer
IMAGE=$1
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
compose up -d --remove-orphans
healthy || { echo "slicer-balancer is not healthy"; exit 1; }
"$DOCKER" ps --filter name=slicer-balancer --format '{{.Names}} {{.Image}} {{.Status}}'
echo "nas-up: ok"
