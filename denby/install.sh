#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root=/opt/denby-t3
old_home=/home/t3dev
old_unit=t3code.service
stock_scope=system
# The fork publishes upstream plus this repository's features (Global System
# Prompt, Dev Boxes). T3_IMAGE_REPO=ghcr.io/dizys/t3code-docker selects plain upstream.
image_repo=${T3_IMAGE_REPO:-ghcr.io/palermostest25/t3code-docker}
stable_image=$image_repo:0.28.18-browser
src=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=$root/migration-state
upgrade_state=$root/image-upgrade
# An image update can only change T3's state and the agents' configuration, so
# the rollback snapshot holds the home's dot-entries without caches and
# toolchains. Projects and other folders stay out: copying all of a large home
# would not fit beside it. Restores use the same rules, so they never touch
# anything outside the snapshot.
snapshot_filter=(--exclude=/.cache/ --exclude=/.npm/ --exclude=/.rustup/ --exclude=/.cargo/
  --exclude=/.local/share/mise/ --exclude=/.t3/caches/ --include='/.*' --exclude='/*')
# Room for pulling, unpacking and extending the new image, beyond the snapshot.
image_headroom_kb=$((5 * 1024 * 1024))

fail() { printf 'T3 migration: %s\n' "$*" >&2; exit 1; }
dc() (
  cd -- "$root"
  docker compose --env-file "$root/.env" "$@"
)
build_sudo_image() {
  if [[ -f $root/compose.override.yaml ]] && grep -q '    image: .*sudo:local' "$root/compose.override.yaml"; then
    dc build t3
  fi
}
stockctl() {
  if [[ $stock_scope == user ]]; then
    local runtime=/run/user/$(id -u t3dev)
    runuser -u t3dev -- env "XDG_RUNTIME_DIR=$runtime" \
      "DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus" systemctl --user "$@"
  else
    systemctl "$@"
  fi
}
mark() {
  printf '%s\n' "$1" > "$state.tmp"
  mv -f "$state.tmp" "$state"
}
set_config() {
  local key=$1 value=$2
  awk -v key="$key" -v value="$value" 'index($0,key "=")==1 {$0=key "=" value} {print}' \
    "$root/.env" > "$root/.env.next"
  mv -f "$root/.env.next" "$root/.env"
}
check_listener() {
  local url=$1 code
  for _ in {1..25}; do
    code=$(curl --max-time 3 -s -o /dev/null -w '%{http_code}' -H 'Host: t3.denby.dev' "$url" || true)
    [[ $code == 401 ]] && return
    sleep 2
  done
  return 1
}
check_stack() {
  local attempt
  for attempt in {1..30}; do
    if dc exec -T -e SELF_TEST=1 access node /app/access.mjs > "$root/check.log" 2>&1; then
      cat "$root/check.log"
      return
    fi
    sleep 2
  done
  cat "$root/check.log" >&2
  return 1
}
pin_image() {
  local expected=${1%:*} pinned
  [[ $expected =~ ^ghcr\.io/(palermostest25|dizys)/t3code-docker$ ]] || return 1
  docker pull "$1" >&2 || return 1
  pinned=$(docker image inspect "$1" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
    awk -v expected="$expected" 'index($0,expected "@sha256:")==1 {print; exit}')
  [[ $pinned == "$expected"@sha256:* && ${pinned#*@sha256:} =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$pinned"
}
check_space() {
  local bytes avail need
  bytes=$(rsync -a --dry-run --stats "${snapshot_filter[@]}" "$root/home/" "$root/.size-probe/" |
    awk -F': ' '/^Total file size/ {gsub(/[^0-9]/, "", $2); print $2}')
  [[ $bytes =~ ^[0-9]+$ ]] || fail 'Could not measure the T3 state snapshot.'
  avail=$(df --output=avail -k "$root" | tail -n 1)
  need=$((bytes / 1024 + image_headroom_kb))
  (( avail >= need )) ||
    fail "An image update needs $((need / 1048576 + 1)) GiB free ($((bytes / 1073741824)) GiB snapshot plus the new image); only $((avail / 1048576)) GiB is free. Nothing was changed."
}
rollback_stock() {
  if [[ -f $root/.env ]]; then
    dc down || return 1
  fi
  if [[ $(cat "$root/stock-enabled") == enabled ]]; then
    stockctl enable "$old_unit" || return 1
  fi
  stockctl start "$old_unit" || return 1
  mark rolled-back
  printf 'Stock T3 is running. The Docker copy and backups are in %s.\n' "$root"
}
rollback_image() {
  local snapshot=$upgrade_state/snapshot
  dc stop || return 1
  # Only complete snapshots are ever renamed into the journal.
  if [[ -d $snapshot ]]; then
    rsync -aHAX --numeric-ids --delete "${snapshot_filter[@]}" "$snapshot/" "$root/home/" || return 1
  fi
  cp "$upgrade_state/env" "$root/.env.next" &&
    mv "$root/.env.next" "$root/.env" &&
    build_sudo_image &&
    dc up -d || return 1
  mv "$upgrade_state" "$root/image-failed-$(date +%s)"
}
[[ $EUID == 0 ]] || fail 'Run as root inside CT 137.'
install -d -m 0700 "$root"
exec 9>"$root/lock"
flock -n 9 || fail 'Another migration or update is running.'

case ${1:-install} in
  rollback)
    [[ -f $state && -f $root/stock-enabled ]] || fail 'No migration to roll back.'
    [[ ! -d $upgrade_state ]] || fail 'Recover the pending image update first.'
    if [[ -f $root/stock-scope ]]; then
      stock_scope=$(cat "$root/stock-scope")
      [[ $stock_scope == system || $stock_scope == user ]] || fail 'Invalid saved stock service scope.'
    fi
    rollback_stock
    exit
    ;;
  rollback-image)
    [[ -f $upgrade_state/env ]] || fail 'No interrupted image update to recover.'
    rollback_image
    exit
    ;;
  update-image)
    [[ -f $state && $(cat "$state") == installed ]] || fail 'Migration is not active.'
    [[ ! -e $upgrade_state ]] || fail 'An image update is already pending. Run rollback-image first.'
    # A snapshot interrupted before it was journaled is incomplete and unused.
    rm -rf "$root"/.upgrade.*
    # No argument takes the newest published browser image.
    version=${2:-browser}
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && version=$version-browser
    [[ $version =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || fail 'Pass a Docker tag such as 0.28.18 or browser.'
    check_space
    candidate=$(pin_image "$image_repo:$version") || fail "Could not pin $image_repo:$version."
    # Keep the deployed copy of this script current when run from a checkout.
    if [[ $src/install.sh -ef $root/install.sh ]]; then :
    else install -m 0755 "$src/install.sh" "$root/install.sh.next" && mv -f "$root/install.sh.next" "$root/install.sh"
    fi
    if grep -Fxq "T3_IMAGE=$candidate" "$root/.env"; then
      printf 'That image is already active.\n'
      exit
    fi
    pending=$(mktemp -d "$root/.upgrade.XXXXXX")
    cp "$root/.env" "$pending/env"
    dc stop
    trap 'dc up -d || true' EXIT
    rsync -aHAX --numeric-ids "${snapshot_filter[@]}" "$root/home/" "$pending/snapshot/"
    mv "$pending" "$upgrade_state"
    trap 'result=$?; if (( result != 0 )); then rollback_image || printf "Recovery required: run %s/install.sh rollback-image\n" "$root" >&2; fi' EXIT
    set_config T3_IMAGE "$candidate"
    build_sudo_image
    dc up -d --pull never
    check_stack
    check_listener http://127.0.0.1:80/
    previous=$(sed -n 's/^T3_IMAGE=//p' "$upgrade_state/env")
    # One verified backup is enough; older ones only fill the disk.
    rm -rf "$root"/image-backup-*
    mv "$upgrade_state" "$root/image-backup-$(date +%s)"
    trap - EXIT
    # The old base image and the replaced sudo layer are no longer used.
    if [[ -n $previous && $previous != "$candidate" ]]; then docker image rm "$previous" > /dev/null 2>&1 || true; fi
    docker image prune -f > /dev/null 2>&1 || true
    printf 'Upgraded and verified %s (%s).\n' "$image_repo:$version" "$candidate"
    exit
    ;;
  install) ;;
  *) fail 'Use install, rollback, update-image [TAG], or rollback-image.' ;;
esac

[[ ! -e $state && ! -e $root/home ]] ||
  fail "Existing migration files in $root. Use its rollback command before another cutover."
# shellcheck disable=SC1091
source /etc/os-release
[[ $ID == debian && $VERSION_CODENAME =~ ^[a-z]+$ ]] || fail 'This installer targets Debian.'
[[ $(getent passwd t3dev | cut -d: -f6) == "$old_home" ]] || fail 'The stock t3dev home differs from the expected layout.'
[[ -d $old_home/.t3 && ! -L $old_home && ! -L $old_home/.t3 ]] ||
  fail "Expected a real T3 state directory at $old_home/.t3."
for folder in projects worktrees; do
  path=$old_home/$folder
  if [[ -L $path || ( -e $path && ! -d $path ) ]]; then
    fail "$path is a symlink or a non-directory. Its data and mount layout need review before migration."
  fi
done
uid=$(id -u t3dev)
gid=$(id -g t3dev)
[[ $uid != 0 && $gid != 0 ]] || fail 'Expected a non-root stock account.'
if systemctl is-active --quiet "$old_unit"; then
  [[ $(systemctl show -p User --value "$old_unit") == t3dev ]] ||
    fail 'The active system t3code.service must run as t3dev.'
  if (stock_scope=user; stockctl is-active --quiet "$old_unit" 2>/dev/null); then
    fail 'Both system and t3dev user T3 services are running. Identify the port 80 listener before migrating.'
  fi
else
  stock_scope=user
  stockctl is-active --quiet "$old_unit" 2>/dev/null ||
    fail 'No active t3code.service found in the system or t3dev user manager.'
fi
enabled=$(stockctl is-enabled "$old_unit" 2>/dev/null || true)
[[ $enabled == enabled || $enabled == disabled ]] || fail "Unexpected $stock_scope stock service enablement: $enabled."
[[ -r $src/compose.yaml && -r $src/access.mjs ]] || fail 'Download the complete installer directory.'

printf 'Cloudflare Access must protect https://t3.denby.dev with Google and an email allow policy.\n'
read -r -p 'Cloudflare team name (the part before .cloudflareaccess.com): ' team </dev/tty
read -r -p 'Access Application AUD tag: ' audience </dev/tty
read -r -p 'Allowed Google email(s), comma separated without spaces: ' emails </dev/tty
[[ $team =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ && $audience =~ ^[a-f0-9]{64}$ &&
   $emails =~ ^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+(,[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+)*$ ]] ||
  fail 'Invalid team name, AUD tag or email list.'

docker_helper=$src/../access/docker.sh
[[ -r $docker_helper ]] || fail 'Download the complete checkout, including access/docker.sh.'
# shellcheck source=../access/docker.sh
source "$docker_helper"
setup_docker rsync
[[ ${T3_ALLOW_SUDO:-0} == 0 || ${T3_ALLOW_SUDO:-0} == 1 ]] || fail 'T3_ALLOW_SUDO must be 0 or 1.'
image=$(pin_image "$stable_image") || fail "Could not pin $stable_image."
docker pull node:24-bookworm-slim
install -m 0755 "$src/install.sh" "$root/install.sh"
install -m 0644 "$src/access.mjs" "$root/access.mjs"
install -m 0600 "$src/compose.yaml" "$root/compose.yaml"
printf '%s\n' "$enabled" > "$root/stock-enabled"
printf '%s\n' "$stock_scope" > "$root/stock-scope"
printf '%s\n' "T3_IMAGE=$image" "T3_UID=$uid" "T3_GID=$gid" \
  "T3_ALLOW_SUDO=${T3_ALLOW_SUDO:-0}" \
  "T3_SETUP_KEY=$(openssl rand -hex 32)" 'T3_BIND=127.0.0.1' 'T3_PORT=18080' \
  "ACCESS_TEAM=$team" "ACCESS_AUD=$audience" "ACCESS_EMAILS=$emails" > "$root/.env"
dc config -q
if [[ ${T3_ALLOW_SUDO:-0} == 1 ]]; then
  bash "$src/../access/permissions.sh" --sudo --prepare "$root"
fi
# Prove Docker can start a container on this LXC before stopping stock T3.
docker run --rm --network none --entrypoint node node:24-bookworm-slim --version
curl --proto '=https' --max-time 10 -fsS "https://$team.cloudflareaccess.com/cdn-cgi/access/certs" > /dev/null

# Keep the original home untouched. Clone it only after every T3 writer has stopped.
backup=$root/stock-backup-$(date +%s)
install -d -m 0700 "$backup"
stockctl cat "$old_unit" > "$backup/t3code.service.txt"
stockctl show -p FragmentPath -p DropInPaths "$old_unit" > "$backup/systemd-paths.txt"
mark cutting-over
trap 'result=$?; if (( result != 0 )); then rollback_stock || printf "Recovery required: run %s/install.sh rollback\n" "$root" >&2; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stockctl stop "$old_unit"
tar --sparse --acls --xattrs --numeric-owner -C /home -czf "$backup/t3dev.tar.gz.partial" t3dev
tar -tzf "$backup/t3dev.tar.gz.partial" > /dev/null
mv "$backup/t3dev.tar.gz.partial" "$backup/t3dev.tar.gz"
rsync -aHAX --numeric-ids "$old_home/" "$root/home/"
for folder in projects worktrees; do
  if [[ ! -d $root/home/$folder ]]; then
    install -d -m 0755 -o "$uid" -g "$gid" "$root/home/$folder"
  fi
done
dc up -d --pull never
check_listener http://127.0.0.1:18080/
check_stack
stockctl disable "$old_unit"
set_config T3_BIND 0.0.0.0
set_config T3_PORT 80
dc up -d --no-deps --pull never access
check_listener http://127.0.0.1:80/
mark installed
trap - EXIT INT TERM
printf 'T3 is ready at https://t3.denby.dev. Rollback command: %s/install.sh rollback\n' "$root"
