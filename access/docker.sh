#!/usr/bin/env bash
# Shared by the fresh installer and the stock migration.

has_packages() {
  local package
  for package in "$@"; do
    if ! apt-cache show "$package" 2>/dev/null | awk '/^Package: / { found=1 } END { exit !found }'; then
      return 1
    fi
  done
}

install_docker_packages() {
  local distro codename arch key_file repo_file tmp key_tmp
  local -x DEBIAN_FRONTEND=noninteractive
  if ! command -v apt-get >/dev/null || ! command -v dpkg >/dev/null; then
    fail 'Automatic package installation requires Debian or Ubuntu. Install Docker Engine, Compose and the missing tools, then retry.'
  fi
  distro=$(source /etc/os-release; printf '%s' "$ID")
  codename=$(source /etc/os-release; printf '%s' "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")
  arch=$(dpkg --print-architecture)
  [[ $distro == debian || $distro == ubuntu ]] && [[ $codename =~ ^[a-z0-9]+$ ]] ||
    fail 'Automatic Docker installation supports Debian and Ubuntu releases with an official Docker repository.'

  apt-get update
  apt-get install -y --no-remove ca-certificates curl openssl util-linux "$@"
  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    return
  fi
  if command -v docker >/dev/null; then
    if has_packages docker-compose-v2; then
      apt-get install -y --no-remove docker-compose-v2
      return
    fi
    if apt-cache show docker-compose 2>/dev/null |
      awk '/^Version: ([0-9]+:)?2\./ { found=1 } END { exit !found }'; then
      apt-get install -y --no-remove docker-compose
      return
    fi
  fi

  if ! has_packages docker-ce docker-ce-cli docker-compose-plugin; then
    key_file=/etc/apt/keyrings/t3code-docker.asc
    repo_file=/etc/apt/sources.list.d/t3code-docker.sources
    install -d -m 0755 /etc/apt/keyrings
    key_tmp=$(mktemp /etc/apt/keyrings/.t3code-docker.XXXXXX)
    if ! curl --proto '=https' -fsSL --max-time 30 "https://download.docker.com/linux/$distro/gpg" -o "$key_tmp"; then
      rm -f -- "$key_tmp"
      fail 'Could not download the official Docker APT key.'
    fi
    chmod 0644 "$key_tmp"
    mv -f "$key_tmp" "$key_file"
    tmp=$(mktemp /etc/apt/sources.list.d/.t3code-docker.XXXXXX)
    printf 'Types: deb\nURIs: https://download.docker.com/linux/%s\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: %s\n' \
      "$distro" "$codename" "$arch" "$key_file" > "$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$repo_file"
    apt-get update
  fi
  if command -v docker >/dev/null; then
    apt-get install -y --no-remove docker-compose-plugin
  else
    apt-get install -y --no-remove docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
}

setup_docker() {
  local program
  local -a extra_packages=("$@") commands=(curl openssl flock "$@")
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    install_docker_packages "${extra_packages[@]}"
  else
    for program in "${commands[@]}"; do
      if ! command -v "$program" >/dev/null; then
        install_docker_packages "${extra_packages[@]}"
        break
      fi
    done
  fi
  docker compose version >/dev/null || fail 'Docker Compose did not start after installing its packages.'
  if ! docker info >/dev/null 2>&1; then
    if ! command -v systemctl >/dev/null || ! systemctl enable --now docker ||
      ! docker info >/dev/null; then
      fail 'Docker could not start. On Proxmox, check CT nesting and keyctl from the host, then retry.'
    fi
  fi
}
