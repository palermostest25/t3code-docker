#!/usr/bin/env bash
set -Eeuo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ ! -f $repo/access/install.sh ]]; then
  printf '%s\n' 'Clone the denby-access branch and run install.sh from that checkout.' >&2
  exit 1
fi
exec bash "$repo/access/install.sh" "$@"
