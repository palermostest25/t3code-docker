#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() { printf 'T3 Access: %s\n' "$*" >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
destination=${T3_ACCESS_INSTALL_DIR:-/opt/t3code-access}

if [[ ${1:-} == --help ]]; then
  printf '%s\n' 'Install T3 Code with Cloudflare Access on a Linux host with Docker Compose.' \
    'Run the script with no arguments. It prompts for any missing Access settings.' \
    'Inputs: T3_DOMAIN, ACCESS_TEAM, ACCESS_AUD, ACCESS_EMAILS.' \
    'Optional: T3_ACCESS_INSTALL_DIR, T3_BIND, T3_PORT, T3_UID, T3_GID, T3_IMAGE_VERSION.'
  exit
fi
[[ $# == 0 ]] || fail 'Use --help for supported settings.'
[[ $EUID == 0 ]] || fail 'Run this installer as root. It writes the deployment under /opt by default.'
[[ $destination == /* && $destination != / && ! -L $destination ]] || fail 'Use an absolute, non-symlink install directory.'
for program in curl docker flock openssl; do
  command -v "$program" >/dev/null || fail "Install $program first."
done
docker compose version >/dev/null || fail 'Install the Docker Compose plugin.'
docker info >/dev/null || fail 'Start Docker before running this installer.'
[[ -r $source_dir/compose.yaml && -r $source_dir/../denby/access.mjs ]] ||
  fail 'Run this script from the access directory in the complete repository checkout.'

domain=${T3_DOMAIN:-}
team=${ACCESS_TEAM:-}
audience=${ACCESS_AUD:-}
emails=${ACCESS_EMAILS:-}
if [[ -z $domain ]]; then read -r -p 'Public T3 hostname, e.g. t3.example.com: ' domain </dev/tty; fi
if [[ -z $team ]]; then read -r -p 'Cloudflare team name: ' team </dev/tty; fi
if [[ -z $audience ]]; then read -r -p 'Cloudflare Access Application AUD tag: ' audience </dev/tty; fi
if [[ -z $emails ]]; then read -r -p 'Allowed Google emails, comma-separated: ' emails </dev/tty; fi
domain=$(printf '%s' "$domain" | tr 'A-Z' 'a-z')
team=$(printf '%s' "$team" | tr 'A-Z' 'a-z')
audience=$(printf '%s' "$audience" | tr 'A-Z' 'a-z')
bind=${T3_BIND:-127.0.0.1}
port=${T3_PORT:-8080}
uid=${T3_UID:-${SUDO_UID:-1000}}
gid=${T3_GID:-${SUDO_GID:-1000}}
version=${T3_IMAGE_VERSION:-0.28.15}
[[ $domain =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$ ]] ||
  fail 'Enter the public hostname without https://, a port or a path.'
[[ $team =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ && $audience =~ ^[a-f0-9]{64}$ &&
   $emails =~ ^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+(,[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+)*$ ]] ||
  fail 'Invalid team name, AUD tag or email list.'
[[ $bind =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && $port =~ ^[0-9]{1,5}$ ]] &&
  (( 10#$port >= 1 && 10#$port <= 65535 )) || fail 'Set a valid IPv4 bind address and port.'
[[ $uid =~ ^[1-9][0-9]{0,9}$ && $gid =~ ^[1-9][0-9]{0,9}$ &&
   $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Invalid user ID, group ID or upstream Docker version.'

# Check the Cloudflare team before starting a new local deployment.
curl --proto '=https' --max-time 10 -fsS "https://$team.cloudflareaccess.com/cdn-cgi/access/certs" >/dev/null

if [[ ! -e $destination ]]; then install -d -m 0700 "$destination"; fi
exec 9>"$destination/.install-lock"
flock -n 9 || fail 'Another installer is using this directory.'
for entry in .env compose.yaml workspace access.mjs; do
  [[ ! -e $destination/$entry && ! -L $destination/$entry ]] ||
    fail "A deployment already exists in $destination. Its configuration and data were kept."
done
canonical_destination=$(cd -- "$destination" && pwd -P)
project_hash=$(printf '%s' "$canonical_destination" | openssl dgst -sha256 -r)

install -m 0644 "$source_dir/../denby/access.mjs" "$destination/access.mjs"
install -m 0600 "$source_dir/compose.yaml" "$destination/compose.yaml"
install -d -m 0755 -o "$uid" -g "$gid" "$destination/workspace"
printf '%s\n' "COMPOSE_PROJECT_NAME=t3code-access-${project_hash:0:12}" \
  "T3_DOMAIN=$domain" "ACCESS_TEAM=$team" "ACCESS_AUD=$audience" \
  "ACCESS_EMAILS=$emails" "T3_BIND=$bind" "T3_PORT=$port" "T3_UID=$uid" "T3_GID=$gid" \
  "T3_IMAGE_VERSION=$version" "T3_SETUP_KEY=$(openssl rand -hex 32)" > "$destination/.env"

compose() (
  unset COMPOSE_PROJECT_NAME T3_DOMAIN ACCESS_TEAM ACCESS_AUD ACCESS_EMAILS \
    T3_BIND T3_PORT T3_UID T3_GID T3_IMAGE_VERSION T3_SETUP_KEY
  docker compose --project-directory "$destination" --env-file "$destination/.env" -f "$destination/compose.yaml" "$@"
)
compose config --quiet
compose pull
if ! compose up -d; then
  compose down
  fail "Could not start Docker Compose. Configuration is in $destination."
fi

check_host=$bind
if [[ $bind == 0.0.0.0 ]]; then check_host=127.0.0.1; fi
for attempt in {1..20}; do
  code=$(curl --max-time 3 -s -o /dev/null -w '%{http_code}' \
    -H "Host: $domain" "http://$check_host:$port/" || true)
  if [[ $code == 401 ]] &&
    compose exec -T -e SELF_TEST=1 access node /app/access.mjs >"$destination/check.log" 2>&1; then
    printf 'Local checks passed. Point your tunnel at HTTP port %s, then open https://%s.\n' "$port" "$domain"
    exit
  fi
  sleep 2
done
printf 'Startup checks failed. See %s/check.log or run docker compose logs in that directory.\n' "$destination" >&2
compose down
exit 1
