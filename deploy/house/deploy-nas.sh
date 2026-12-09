#!/bin/sh
# Deploy git.dev.abaci.one/antialias/slicer-balancer:<short sha> to the NAS (/volume1/docker/slicer-balancer/).
# Run by .woodpecker/deploy.yml's deploy-nas step, in alpine, from the repo root, after the image
# is pushed.
# Env: NAS_SSH_KEY (the slicer-balancer-ci@woodpecker deploy key), GITEA_TOKEN (packages read for
# the NAS's docker login; repository read for asking the forge where main is), CI_COMMIT_SHA.
# Ships deploy/house/docker-compose.yml (keeping the last one as docker-compose.yml.prev), flips
# .env.image atomically, then copies deploy/house/nas-up.sh there and runs it (it finishes even if
# this step is cancelled). Never writes the NAS's .env.
set -eu

NAS=antialias@192.168.86.51
DIR=/volume1/docker/slicer-balancer
SHORT_SHA=$(echo "$CI_COMMIT_SHA" | head -c 8)
IMAGE=git.dev.abaci.one/antialias/slicer-balancer:$SHORT_SHA

apk add --no-cache openssh-client curl jq >/dev/null
mkdir -p ~/.ssh
printf '%s\n' "$NAS_SSH_KEY" > ~/.ssh/id_ed25519
chmod 600 ~/.ssh/id_ed25519
# Every ssh reads a pipe, a file or /dev/null (-n): Woodpecker feeds the step's script on stdin.
nas() { ssh -o StrictHostKeyChecking=accept-new -i ~/.ssh/id_ed25519 "$NAS" "$@"; }

# Only main's newest commit goes live: a run that ends after a newer push leaves it to that run.
MAIN=$(curl -fsS -m 30 -H "Authorization: token $GITEA_TOKEN" \
  https://git.dev.abaci.one/api/v1/repos/antialias/slicer-balancer/branches/main | jq -er .commit.id)
if [ "$MAIN" != "$CI_COMMIT_SHA" ]; then
  echo "main is at $MAIN now, not $CI_COMMIT_SHA: the newer run deploys it"
  exit 0
fi

printf '%s\n' "$GITEA_TOKEN" | nas '/usr/local/bin/docker login git.dev.abaci.one -u antialias --password-stdin'
nas "mkdir -p $DIR/data && cd $DIR && { cp -f docker-compose.yml docker-compose.yml.prev 2>/dev/null || true; } && cat > docker-compose.yml" < deploy/house/docker-compose.yml
printf 'IMAGE_TAG=%s\n' "$SHORT_SHA" | nas "cd $DIR && cat > .env.image.tmp && mv -f .env.image.tmp .env.image"
# Replaced by rename, never rewritten in place: a run still going reads its own file as it goes.
nas "cat > $DIR/nas-up.sh.tmp && mv -f $DIR/nas-up.sh.tmp $DIR/nas-up.sh" < deploy/house/nas-up.sh
nas -n "sh $DIR/nas-up.sh $IMAGE"
echo "deployed slicer-balancer:$SHORT_SHA"
