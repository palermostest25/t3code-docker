#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() { printf 'T3 permissions: %s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail 'Run as root on the T3 Docker host.'
sudo_access=
case ${1:-} in
  --sudo) sudo_access=1; shift ;;
  --no-sudo) sudo_access=0; shift ;;
esac
prepare=0
if [[ ${1:-} == --prepare ]]; then prepare=1; shift; fi
[[ $# -le 1 ]] || fail 'Usage: permissions.sh [--sudo|--no-sudo] [deployment-directory]'
root=${1:-/opt/denby-t3}
[[ -f $root/compose.yaml && -f $root/.env ]] || fail "Could not find the T3 deployment in $root."
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$root"

lock=.install-lock
if [[ -f migration-state ]]; then
  [[ $(cat migration-state) == installed ]] || fail 'The migration has not finished.'
  [[ ! -d image-upgrade ]] || fail 'Recover the pending image upgrade first.'
  [[ -f $source_dir/../denby/install.sh ]] || fail 'The migration runner is missing from this checkout.'
  lock=lock
fi
if [[ $prepare == 0 ]]; then
  exec 9>"$lock"
  flock -n 9 || fail 'Another T3 operation is running.'
fi

marker='# Managed by t3code-docker/access/permissions.sh'
override=compose.override.yaml
if [[ -e $override || -L $override ]]; then
  [[ -f $override && ! -L $override && $(head -n 1 "$override") == "$marker" ]] ||
    fail "$override is locally managed. Add NET_RAW and your chosen T3_ALLOW_SUDO setting to its t3 service."
fi
if [[ -z $sudo_access && -f $override ]]; then
  sudo_access=$(awk '/^      T3_ALLOW_SUDO: "1"$/ { print "1" } /^      T3_ALLOW_SUDO: "0"$/ { print "0" }' "$override")
fi

tmp=$(mktemp -d .t3-permissions.XXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
{
  printf '%s\n' "$marker" 'services:' '  t3:' '    cap_add: [NET_RAW]'
  if [[ -n $sudo_access ]]; then
    printf '%s\n' '    environment:' "      T3_ALLOW_SUDO: \"$sudo_access\""
  fi
  if [[ $sudo_access == 1 ]]; then
    cat <<'COMPOSE'
    image: "${COMPOSE_PROJECT_NAME:-denby-t3}-sudo:local"
    build:
      context: ./.t3-permissions-build
      args:
        T3_BASE_IMAGE: "${T3_IMAGE:-ghcr.io/dizys/t3code-docker:${T3_IMAGE_VERSION:-0.28.16}-browser}"
      dockerfile_inline: |
        ARG T3_BASE_IMAGE
        FROM $${T3_BASE_IMAGE}
        RUN apt-get update && apt-get install -y --no-install-recommends sudo && rm -rf /var/lib/apt/lists/*
COMPOSE
  fi
} > "$tmp/override.yaml"
compose() { docker compose --env-file .env "$@"; }
if [[ $sudo_access == 1 ]]; then install -d -m 0700 .t3-permissions-build; fi
compose -f compose.yaml -f "$tmp/override.yaml" config --quiet
if [[ $sudo_access == 1 ]]; then
  compose -f compose.yaml -f "$tmp/override.yaml" build t3
fi

if [[ -f $override ]]; then cp "$override" "$tmp/previous"; fi
mv -f "$tmp/override.yaml" "$override"
if [[ $prepare == 1 ]]; then exit; fi
if ! compose up -d --no-deps t3; then
  if [[ -f $tmp/previous ]]; then mv -f "$tmp/previous" "$override"; else rm -f "$override"; fi
  compose up -d --no-deps t3 || true
  fail 'Could not recreate T3 with the new permissions.'
fi

if [[ -f migration-state ]]; then
  install -m 0755 "$source_dir/../denby/install.sh" "$tmp/install.sh"
  mv -f "$tmp/install.sh" install.sh
fi
printf 'NET_RAW is enabled for T3.\n'
if [[ -n $sudo_access ]]; then
  printf 'Passwordless sudo inside the T3 container: %s\n' "$sudo_access"
fi
