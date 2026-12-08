#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() { printf 'T3 WebUI: %s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail 'Run as root on the T3 Docker host.'
[[ $# -le 1 ]] || fail 'Usage: update-webui.sh [deployment-directory]'
deployment=${1:-/opt/denby-t3}
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ -r $repo/denby/access.mjs ]] || fail 'Run this script from the repository checkout.'
cd -- "$deployment"
for file in compose.yaml .env access.mjs; do
  [[ -f $file && ! -L $file ]] || fail "Expected a regular file at $deployment/$file."
done
lock=.install-lock
if [[ -f migration-state ]]; then
  [[ $(cat migration-state) == installed && ! -d image-upgrade ]] ||
    fail 'Finish or recover the pending deployment change first.'
  lock=lock
fi
exec 9>"$lock"
flock -n 9 || fail 'Another T3 operation is running.'

compose() { docker compose --env-file .env "$@"; }
recreate() { compose up -d --no-deps --force-recreate access; }
tmp=$(mktemp -d .webui-update.XXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
cp -p compose.yaml "$tmp/old-compose"
cp -p access.mjs "$tmp/old-proxy"

if grep -q '^[[:space:]]*T3_WEBUI_PASSWORD:' compose.yaml; then
  cp -p compose.yaml "$tmp/compose"
else
  awk '
    /^  access:$/ { in_access = 1 }
    /^  [^ ]/ && !/^  access:$/ { in_access = 0 }
    { print }
    in_access && /^      ACCESS_EMAILS:/ {
      print "      T3_WEBUI_PASSWORD: ${T3_WEBUI_PASSWORD:-}"
      added++
    }
    END { if (added != 1) exit 1 }
  ' compose.yaml > "$tmp/compose" || fail 'Could not find the Access service environment in compose.yaml.'
fi
install -m 0644 "$repo/denby/access.mjs" "$tmp/proxy"

restore() {
  mv -f "$tmp/old-compose" compose.yaml
  mv -f "$tmp/old-proxy" access.mjs
}
mv -f "$tmp/compose" compose.yaml
mv -f "$tmp/proxy" access.mjs
if ! compose config --quiet; then
  restore
  fail 'Compose validation failed. The prior configuration was restored.'
fi
if recreate; then
  for _ in {1..10}; do
    if compose exec -T access node -e '
      fetch("http://127.0.0.1:8081/", { signal: AbortSignal.timeout(1000) })
        .then(response => { if (response.status !== 403) process.exit(1); })
        .catch(() => process.exit(1));
    ' >/dev/null 2>&1; then
      printf '%s\n' 'Updated the T3 WebUI proxy. T3_WEBUI_PASSWORD in .env controls the password prompt.'
      exit 0
    fi
    sleep 1
  done
fi
restore
recreate || true
fail 'The updated proxy failed its startup check. The prior files were restored.'
