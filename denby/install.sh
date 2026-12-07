#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root=/opt/denby-t3
old_home=/home/t3dev
old_unit=t3code.service
stable_image=ghcr.io/dizys/t3code-docker:0.28.15-browser
src=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=$root/migration-state
upgrade_state=$root/image-upgrade

fail() { printf 'T3 migration: %s\n' "$*" >&2; exit 1; }
dc() { docker compose --project-directory "$root" --env-file "$root/.env" -f "$root/compose.yaml" "$@"; }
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
  local expected='ghcr.io/dizys/t3code-docker' pinned
  docker pull "$1" >&2 || return 1
  pinned=$(docker image inspect "$1" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
    awk -v expected="$expected" 'index($0,expected "@sha256:")==1 {print; exit}')
  [[ $pinned =~ ^ghcr\.io/dizys/t3code-docker@sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$pinned"
}
rollback_stock() {
  if [[ -f $root/.env ]]; then
    dc down || return 1
  fi
  if [[ $(cat "$root/stock-enabled") == enabled ]]; then
    systemctl enable "$old_unit" || return 1
  fi
  systemctl start "$old_unit" || return 1
  mark rolled-back
  printf 'Stock T3 is running. The Docker copy and backups are in %s.\n' "$root"
}
rollback_image() {
  local snapshot=$upgrade_state/snapshot
  dc stop || return 1
  if [[ -e $snapshot && ! -e $upgrade_state/failed-home ]]; then
    mv "$root/home" "$upgrade_state/failed-home" || return 1
  fi
  if [[ -e $snapshot ]]; then
    mv "$snapshot" "$root/home" || return 1
  fi
  cp "$upgrade_state/env" "$root/.env.next" &&
    mv "$root/.env.next" "$root/.env" &&
    dc up -d || return 1
  mv "$upgrade_state" "$root/image-failed-$(date +%s)"
}
setup_docker() {
  apt-get update
  apt-get install -y ca-certificates curl rsync openssl util-linux
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    install -d -m 0755 /etc/apt/keyrings
    curl --proto '=https' -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/denby-docker.asc
    chmod 0644 /etc/apt/keyrings/denby-docker.asc
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/denby-docker.asc] https://download.docker.com/linux/debian %s stable\n' \
      "$(dpkg --print-architecture)" "$VERSION_CODENAME" > /etc/apt/sources.list.d/denby-docker.list
    apt-get update
    if command -v docker >/dev/null; then
      apt-get install -y docker-compose-plugin
    else
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    fi
  fi
  systemctl enable --now docker
  docker info >/dev/null || fail 'Docker cannot start in this LXC. Check the Proxmox nesting and keyctl settings.'
}

[[ $EUID == 0 ]] || fail 'Run as root inside CT 137.'
install -d -m 0700 "$root"
exec 9>"$root/lock"
flock -n 9 || fail 'Another migration or update is running.'

case ${1:-install} in
  rollback)
    [[ -f $state && -f $root/stock-enabled ]] || fail 'No migration to roll back.'
    [[ ! -d $upgrade_state ]] || fail 'Recover the pending image update first.'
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
    version=${2:-}
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Pass an upstream Docker release such as 0.28.15.'
    candidate=$(pin_image "ghcr.io/dizys/t3code-docker:${version}-browser") || fail 'Could not pin candidate image.'
    if grep -Fxq "T3_IMAGE=$candidate" "$root/.env"; then
      printf 'That image is already active.\n'
      exit
    fi
    pending=$(mktemp -d "$root/.upgrade.XXXXXX")
    cp "$root/.env" "$pending/env"
    dc stop
    trap 'dc up -d || true' EXIT
    rsync -aHAX --numeric-ids "$root/home/" "$pending/snapshot/"
    mv "$pending" "$upgrade_state"
    trap 'result=$?; if (( result != 0 )); then rollback_image || printf "Recovery required: run %s/install.sh rollback-image\n" "$root" >&2; fi' EXIT
    set_config T3_IMAGE "$candidate"
    dc up -d --pull never
    check_stack
    check_listener http://127.0.0.1:80/
    mv "$upgrade_state" "$root/image-backup-$(date +%s)"
    trap - EXIT
    printf 'Upgraded and verified upstream Docker image %s.\n' "$version"
    exit
    ;;
  install) ;;
  *) fail 'Use install, rollback, update-image VERSION, or rollback-image.' ;;
esac

[[ ! -e $state && ! -e $root/home ]] ||
  fail "Existing migration files in $root. Use its rollback command before another cutover."
# shellcheck disable=SC1091
source /etc/os-release
[[ $ID == debian && $VERSION_CODENAME =~ ^[a-z]+$ ]] || fail 'This installer targets Debian.'
[[ $(getent passwd t3dev | cut -d: -f6) == "$old_home" ]] || fail 'The stock t3dev home differs from the expected layout.'
[[ -d $old_home/.t3 && ! -L $old_home && ! -L $old_home/.t3 &&
   -d $old_home/projects && ! -L $old_home/projects &&
   -d $old_home/worktrees && ! -L $old_home/worktrees ]] || fail 'Stock state, projects or worktrees differ from the expected layout.'
[[ $(systemctl show -p User --value "$old_unit") == t3dev ]] || fail 'Expected stock t3code.service running as t3dev.'
systemctl is-active --quiet "$old_unit" || fail 'Stock T3 service must be running before migration.'
enabled=$(systemctl is-enabled "$old_unit" 2>/dev/null || true)
[[ $enabled == enabled || $enabled == disabled ]] || fail 'Unexpected stock service enablement.'
uid=$(id -u t3dev)
gid=$(id -g t3dev)
[[ $uid != 0 && $gid != 0 ]] || fail 'Expected a non-root stock account.'
[[ -r $src/compose.yaml && -r $src/access.mjs ]] || fail 'Download the complete installer directory.'

printf 'Cloudflare Access must protect https://t3.denby.dev with Google and an email allow policy.\n'
read -r -p 'Cloudflare team name (the part before .cloudflareaccess.com): ' team </dev/tty
read -r -p 'Access Application AUD tag: ' audience </dev/tty
read -r -p 'Allowed Google email(s), comma separated without spaces: ' emails </dev/tty
[[ $team =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ && $audience =~ ^[a-f0-9]{64}$ &&
   $emails =~ ^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+(,[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+)*$ ]] ||
  fail 'Invalid team name, AUD tag or email list.'

setup_docker
image=$(pin_image "$stable_image") || fail "Could not pin $stable_image."
docker pull node:24-bookworm-slim
install -m 0755 "$src/install.sh" "$root/install.sh"
install -m 0644 "$src/access.mjs" "$root/access.mjs"
install -m 0600 "$src/compose.yaml" "$root/compose.yaml"
printf '%s\n' "$enabled" > "$root/stock-enabled"
printf '%s\n' "T3_IMAGE=$image" "T3_UID=$uid" "T3_GID=$gid" \
  "T3_SETUP_KEY=$(openssl rand -hex 32)" 'T3_BIND=127.0.0.1' 'T3_PORT=18080' \
  "ACCESS_TEAM=$team" "ACCESS_AUD=$audience" "ACCESS_EMAILS=$emails" > "$root/.env"
dc config -q
# Prove Docker can start a container on this LXC before stopping stock T3.
docker run --rm --network none --entrypoint node node:24-bookworm-slim --version
curl --proto '=https' --max-time 10 -fsS "https://$team.cloudflareaccess.com/cdn-cgi/access/certs" > /dev/null

# Keep the original home untouched. Clone it only after every T3 writer has stopped.
backup=$root/stock-backup-$(date +%s)
install -d -m 0700 "$backup"
systemctl cat "$old_unit" > "$backup/t3code.service.txt"
systemctl show -p FragmentPath -p DropInPaths "$old_unit" > "$backup/systemd-paths.txt"
mark cutting-over
trap 'result=$?; if (( result != 0 )); then rollback_stock || printf "Recovery required: run %s/install.sh rollback\n" "$root" >&2; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
systemctl stop "$old_unit"
tar --sparse --acls --xattrs --numeric-owner -C /home -czf "$backup/t3dev.tar.gz.partial" t3dev
tar -tzf "$backup/t3dev.tar.gz.partial" > /dev/null
mv "$backup/t3dev.tar.gz.partial" "$backup/t3dev.tar.gz"
rsync -aHAX --numeric-ids "$old_home/" "$root/home/"
dc up -d --pull never
check_listener http://127.0.0.1:18080/
check_stack
systemctl disable "$old_unit"
set_config T3_BIND 0.0.0.0
set_config T3_PORT 80
dc up -d --no-deps --pull never access
check_listener http://127.0.0.1:80/
mark installed
trap - EXIT INT TERM
printf 'T3 is ready at https://t3.denby.dev. Rollback command: %s/install.sh rollback\n' "$root"
