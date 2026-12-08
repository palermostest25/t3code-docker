# Set up T3 Code with Google sign-in

Run T3 Code on a Linux host. Use Google sign-in through Cloudflare Access for the browser, and T3 Connect for the desktop and mobile apps. Connect CLIProxyAPI and OpenRouter in T3 Setup when you want additional model routes.

## 1. Set up Cloudflare Access

1. In [Cloudflare Zero Trust](https://one.dash.cloudflare.com/), open **Settings → Team name and domain**. Copy the team name before `.cloudflareaccess.com`.
2. In [Google Cloud Console](https://console.cloud.google.com/), open **Google Auth Platform**. Create or select a project, configure the consent screen, then create a **Web application** OAuth client. For personal Google accounts, choose **External**. If the app is in Testing, add the intended Google accounts as test users.
3. Set the Google OAuth origins and callback using your Cloudflare team name.

| Google field | Value |
| --- | --- |
| Authorized JavaScript origins | `https://YOUR-TEAM.cloudflareaccess.com` |
| Authorized redirect URIs | `https://YOUR-TEAM.cloudflareaccess.com/cdn-cgi/access/callback` |

4. In Cloudflare, open **Integrations → Identity providers → Add new identity provider → Google**. Enter the Google **Client ID** and **Client secret**, enable **PKCE**, save, and test the connection.
5. Open **Access controls → Applications → Create new application → Self-hosted and private**. Add your public hostname, such as `t3.example.com`, and leave Path blank. This covers the web UI, API, and `/__setup`. Add an **Allow → Include → Emails** policy for the intended Google accounts. Select Google as the login method. **Apply instant authentication** sends visitors straight to Google when it is the only login method.
6. Open the application's **Edit → Additional settings** and copy the **Application Audience (AUD) Tag**. The installer asks for the team name, AUD tag, and the same allowed email addresses. The Google client secret stays in Cloudflare.

[Cloudflare Google setup](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/) · [Self-hosted Access apps](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Where to find the AUD tag](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#get-your-aud-tag)

## 2. Install on the host

Run as root on a fresh Linux host. Debian and Ubuntu installs set up Docker Engine and Compose if needed. Have Git available to download the repository.

```sh
git clone --depth 1 -b main https://github.com/palermostest25/t3code-docker.git && cd t3code-docker && ./install.sh --fresh
```

The installer prompts for the public hostname and Access settings. It checks that the origin denies unauthenticated requests and that T3 can issue a native browser session. It stores configuration under `/opt/t3code-access`, the workspace in that directory, and agent data and services in Docker volumes.

**Existing Denby CT 137:** Use `./install.sh --migrate` as root inside CT 137. That installer retains port 80, copies the stock home, and keeps a rollback backup. See the [CT 137 migration and rollback guide](../denby/README.md).

## 3. Point the tunnel at T3

In Cloudflare Tunnel, route the public hostname from step 1 to the matching private origin. Keep the public hostname in the origin Host header.

| Deployment | Tunnel service URL |
| --- | --- |
| Fresh install with `cloudflared` on the same host | `http://127.0.0.1:8080` |
| Fresh install with an external connector | `http://DOCKER-HOST-LAN-IP:8080`. Set `T3_BIND` to that private IP when installing. |
| Denby CT 137 migration | Keep the existing route to `http://CT-137-LAN-IP:80`. |

Open your public URL in a private browser window. Sign in with an allowed Google account and confirm T3 opens. Then visit `https://YOUR-HOSTNAME/__setup` to open the setup console.

## Optional WebUI password

Set `T3_WEBUI_PASSWORD` in the deployment's `.env` to require a password after Cloudflare Access. The unlock lasts 30 minutes, and Cloudflare Access still applies. The password setting is used by the WebUI proxy for browser visits over the public HTTPS hostname.

```dotenv
T3_WEBUI_PASSWORD='replace-with-a-long-unique-password'
```

On an existing deployment, run the updater from the repository checkout after editing `.env`:

```sh
bash access/update-webui.sh /opt/t3code-access
```

For CT 137, use `/opt/denby-t3` as the path. The updater recreates the `access` service and preserves the rest of the Compose configuration. To apply a later password change or turn off the password by clearing the value, run `docker compose up -d --no-deps access` from the deployment directory.

## 4. Set up T3 Connect for Desktop and iOS

1. In **T3 Setup → Access → T3 Connect**, choose **Set up → T3 Connect tunnel**. Follow the approval link with your T3 account and restart T3 when Setup prompts you.
2. Open the T3 Code desktop or mobile app and sign in to the **same T3 Connect account**. The server should appear in **Settings → Environments**. Select it as the host for a new thread.
3. If the environment appears offline, open its **Details** in **Settings → Environments** and check the first failed connection stage.

Use the Cloudflare hostname for browser sessions. Use the T3 Connect account to discover the server from native clients. **Notifications only** is for activity publishing when you already have a separate way to reach the server.

[Docker T3 Connect setup](https://github.com/dizys/t3code-docker/blob/main/docs/remote-access.md) · [T3 Connect troubleshooting](https://t3.codes/docs/t3-connect-troubleshooting) · [iPhone app](https://apps.apple.com/app/id6787819824)

## 5. Add agents and gateways

Sign in to native agents under **Setup → Agents**, then enable the ones you use under **T3 Code → Settings → Providers**. Open the model picker in a new thread to select a route.

| Route | Setup |
| --- | --- |
| Native Claude Code | Sign in to Claude Code with your Anthropic account. |
| Native Codex | Sign in to Codex with your ChatGPT account. |
| OpenCode · CLIProxyAPI | **Setup → Gateways → Add gateway → CLIProxyAPI**. Enter the private address, such as `http://PROXY-LAN-IP:8317`, and the CLIProxyAPI **client** key. Select **OpenCode** under **Use in**. |
| OpenCode · OpenRouter | Add **OpenRouter** as a separate gateway with its OpenRouter inference key. Select **OpenCode** under **Use in**. |

Setup tests which models the gateway advertises. Send a short prompt from a new thread on each route to check that inference works. To remove extra **Claude · CLIProxyAPI** or **Codex · CLIProxyAPI** entries, edit the gateway, clear those agents, and save.

### Choose your CLIProxyAPI account per thread

Each account owner authorizes their account in CLIProxyAPI. In **CLIProxyAPI → Auth Files → Claude → Auth File Details / Edit**, set a distinct **Prefix** on each account, such as `mine` and `friend`. Do the same under **Codex** if you want to choose between Codex accounts. In **T3 Setup → Gateways → CLIProxyAPI**, refresh the catalog and apply the changes. In the model picker, search for `mine/` or `friend/`. Send a test prompt for each prefix and check the corresponding credential counters in CLIProxyAPI.

Prefixes let clients select an account. To restrict each person's access to their own quota, give each person a separate CLIProxyAPI endpoint with its own auth directory and client key. Give each person access only to their own endpoint. Users of one T3 installation share its workspace and terminal access.

[Gateway setup and model refresh](https://github.com/dizys/t3code-docker/blob/main/docs/gateways.md) · [CLIProxyAPI credential management](https://help.router-for.me/management/api)

## 6. Everyday use

- **Default model:** In **T3 Code → Settings → Threads → Default model**, pick your preferred model. If a project keeps choosing a different one, check its setting and choose **Inherit** or set a project default.
- **MacBook host:** On the Mac, open T3 Desktop → **Settings → Sharing & access** and enable **T3 Connect**. Start a thread on the MacBook host. For Mac screen capture and clicking, install [Peekaboo](https://github.com/openclaw/Peekaboo/blob/main/docs/quickstart.md) on the Mac and grant macOS Accessibility and Screen Recording for the tool.
- **Container permissions:** The T3 service includes `NET_RAW`. To opt into passwordless sudo inside the container on a new install, use `T3_ALLOW_SUDO=1 ./install.sh --fresh`. For an existing deployment, run `./access/permissions.sh --sudo /opt/t3code-access`. For CT 137, the directory is `/opt/denby-t3`. The helper recreates T3, so finish active turns first. Use `--no-sudo` to turn it off.

## 7. Hand a project to a teammate

Commit and push the project's changes to its Git remote. Give your teammate repository access and the exact branch or commit. In T3 Desktop, they can select their own environment, choose **Add Project**, and clone the repository with their own Git credentials. Include a short handoff note with the next task, setup steps, test status, and any open questions. If you use project actions, check in `t3.json` so they travel with the repo. Share required environment variables by name and let your teammate configure their own credentials.

[Clone a project in T3](https://t3.codes/docs/source-control) · [Project configuration](https://t3.codes/docs/t3-json)

## 8. Maintain and troubleshoot

Run Docker Compose commands from the deployment directory.

| Task | Command |
| --- | --- |
| Check status | `docker compose ps` |
| Read recent logs | `docker compose logs --tail=100` |
| Restart | `docker compose restart` |
| Stop and retain volumes | `docker compose down` |

- **Runtime and tools:** Use **T3 Setup → Updates**.
- **Docker image:** Back up the workspace, home and services volumes. Change `T3_IMAGE_VERSION` in `.env`, then run `docker compose pull --ignore-buildable && docker compose up -d --build`. For CT 137, use the [snapshot-and-rollback updater](../denby/README.md#updates).
- **OpenRouter rejects a key:** Check that the selected gateway has an OpenRouter inference key. For a manually configured OpenCode 2 instance, a saved account can take precedence over `OPENROUTER_API_KEY`. Confirm which host, binary and Server URL the provider uses before updating its credentials.
- **CLIProxyAPI shows OpenRouter models:** Check the catalog that CLIProxyAPI advertises. If it still advertises OpenRouter aliases, disable that upstream in CLIProxyAPI if you want OpenRouter billed through its separate T3 entry. Refresh and apply the gateway catalog in T3.

For scripted fresh installs, set `T3_DOMAIN`, `ACCESS_TEAM`, `ACCESS_AUD`, and `ACCESS_EMAILS` in the environment. Run `./install.sh --help` for optional settings.
