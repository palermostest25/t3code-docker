# Install T3 Code with Cloudflare Access

Run this installer on Debian or Ubuntu with Git. It installs Docker Engine and Compose when needed, then starts the full upstream T3 Code Docker image and its authentication proxy. Other Linux distributions can run it with Docker Engine, Compose, curl and OpenSSL already installed. Cloudflare can present Google login, then the proxy creates a normal T3 browser session automatically.

## Set up the hostname

1. In Cloudflare Zero Trust, add Google under **Integrations → Identity providers**.
2. Create a **Self-hosted and private** Access app. Add your public hostname and leave the path blank. Choose **Google** and make an **Allow** policy for the exact email addresses you trust with terminal access.
3. Copy your Cloudflare team name and the Access application's **Application Audience (AUD) Tag**. Find the AUD tag under **Applications → Edit → Additional settings**.
4. Point your existing Cloudflare Tunnel at the installer's HTTP origin, `http://127.0.0.1:8080` by default. If cloudflared runs on another machine, set `T3_BIND` to the Docker host's private IPv4 address and use that address in the tunnel route. Preserve the public hostname in the Host header.

## Install

Run as root on the Docker host. The script prompts for the hostname, Cloudflare team name, AUD tag, and email list. If it finds stock T3 data under `/home/t3dev/.t3`, it asks whether to migrate CT 137 or make a fresh instance. Pass `--fresh` or `--migrate` to select explicitly.

```sh
bash -c 'set -e; d=$(mktemp -d); trap "rm -rf -- \"\$d\"" EXIT; git clone -q --depth 1 -b denby-access https://github.com/palermostest25/t3code-docker.git "$d"; bash "$d/access/install.sh"'
```

For a scripted install, supply `T3_DOMAIN`, `ACCESS_TEAM`, `ACCESS_AUD` and `ACCESS_EMAILS` as environment variables. Optional settings are `T3_ACCESS_INSTALL_DIR` (default `/opt/t3code-access`), `T3_BIND` (default `127.0.0.1`), `T3_PORT` (default `8080`), `T3_UID` and `T3_GID` (default to the invoking sudo user's IDs or `1000`), and `T3_IMAGE_VERSION` (an upstream Docker release number). Installation requires a fresh deployment directory.

The deployment keeps its workspace on the host and its T3 state, tools and optional services in persistent Docker volumes. The installer checks that unauthenticated requests are denied and that T3 can issue a browser session. After pointing your tunnel at it, open your hostname in a private browser window to test Google sign-in.

## Manage the deployment

The T3 service has `NET_RAW` for raw sockets. To let agents run local admin commands, set `T3_ALLOW_SUDO=1` for a new install, or run `bash access/permissions.sh --sudo /opt/t3code-access` from the checkout for an existing deployment. It recreates T3 and may interrupt active turns. Use `--no-sudo` to disable passwordless sudo again. This grants root inside the T3 container. Mac access is configured on the Mac.

Run the following in the deployment directory.

| Task | Command |
| --- | --- |
| Check containers | `docker compose ps` |
| See logs | `docker compose logs --tail=100` |
| Restart | `docker compose restart` |
| Stop and retain data | `docker compose down` |

Use **Setup → Updates** in T3 for runtime and tool updates. To update the Docker image, back up the home and services volumes and workspace, change `T3_IMAGE_VERSION` in `.env`, then run `docker compose pull --ignore-buildable && docker compose up -d --build`. Run `docker compose exec -T -e SELF_TEST=1 access node /app/access.mjs` to check the new image's native browser session.

For the existing Debian CT 137 installation, use the [migration installer](../denby/README.md) with rollback.
