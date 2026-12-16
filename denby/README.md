# Denby T3 Code on CT 137

This deployment runs the full upstream `dizys/t3code-docker` browser image alongside a small Access proxy. Cloudflare presents Google sign-in on `t3.denby.dev`. The proxy verifies signed Cloudflare Access application tokens and exchanges a short-lived grant for a standard T3 browser cookie. The user lands in T3 without entering a code. Every HTTP request and WebSocket handshake on port 80 must pass Access validation.

## Cloudflare setup

For the complete [Google sign-in, T3 Connect, and gateway walkthrough](../access/README.md), start with Cloudflare setup and continue here for the CT 137 cutover.

1. In Cloudflare Zero Trust → Integrations → Identity providers, enable Google. Use Google's OAuth redirect URL from Cloudflare.
2. Under Access → Applications, create a **Self-hosted** app covering the whole `t3.denby.dev` hostname, including the app's API and Setup paths. Select Google as its login method, and allow only the intended Google email addresses. Enable Instant Auth if you want the hostname to jump straight to Google. Copy the application's **AUD tag**. Use a short Cloudflare Access session duration for a shell-enabled app.
3. Keep your existing tunnel route to the CT's HTTP port 80. Preserve the `t3.denby.dev` Host header. Configure HTTPS at Cloudflare and keep the HTTP origin on your private network. If the tunnel uses the hostname as a tunnel origin override, use the existing CT IP for the URL and set the Host override to `t3.denby.dev`.

The installer asks for the Cloudflare team slug, AUD tag and email allowlist. Google client credentials stay in Cloudflare. All listed Google users share the T3 owner's workspace and terminal access. A desktop app pointed at the Access hostname will need to satisfy Access. The Google flow here targets browsers. The normal T3 desktop app can still be used with its own native connection methods.

## Migration

Run at a root shell **inside** Debian CT 137. Exit active agents before starting.

```sh
bash -c 'set -e; d=$(mktemp -d); trap "rm -rf -- \"\$d\"" EXIT; git clone -q --depth 1 -b main https://github.com/palermostest25/t3code-docker.git "$d"; bash "$d/install.sh" --migrate'
```

The installer expects a running `t3code.service` for `t3dev` and its state at `/home/t3dev/.t3`. The service can be in the system or user manager. If `projects` or `worktrees` is missing, the installer creates it in the Docker copy. It checks Docker before stopping stock T3. An unprivileged LXC typically needs Proxmox's nesting and keyctl features enabled. The installer stages the new stack on loopback and checks that a native browser session can be issued and verified before switching port 80. It also checks that unauthenticated origin requests are denied on the final port. The first run installs supported agents and toolchains in the background.

Stock T3's home remains in place. The installer also saves a compressed, root-only archive and the stock systemd configuration under `/opt/denby-t3/stock-backup-*`. The new stack runs against a separate copy of the home and sees the original absolute project and worktree paths. Any files that a symlink points to outside the old home remain at their original host locations and need their own mounts if a project depends on them. The managed service volume, provider configuration and local work persist across restarts.

When the site opens, use **Setup → Gateways** to verify the existing provider paths and configure the Docker gateway integrations. CLIProxyAPI is at `http://192.168.1.10:8317`. Its inference key is the client API key. Confirm model discovery, a test prompt, your GitHub identity, and one existing worktree before relying on the cutover.

To switch back inside CT 137:

```sh
/opt/denby-t3/install.sh rollback
```

Rollback reopens the untouched stock data as of migration. Work done afterward stays in the Docker copy. If you also want the old browser login, remove or adjust the Cloudflare Access app after verifying native T3 pairing is active.

## Optional WebUI password

Set `T3_WEBUI_PASSWORD` in `/opt/denby-t3/.env` and run `bash access/update-webui.sh /opt/denby-t3` from the repository checkout. See the [WebUI password instructions](../access/README.md#optional-webui-password).

## Updates

For an existing migration, run `bash access/permissions.sh --sudo` from the checkout to apply `NET_RAW` and enable passwordless sudo inside T3. This recreates the T3 container, so finish active turns first. New migrations can set `T3_ALLOW_SUDO=1` when running the installer. Use `--no-sudo` to disable the override.

- **T3 runtime, providers and tools:** Use the upstream **Setup → Updates** page. It retains Stable and Nightly, verifies release packages and supports rollback for a failed T3 runtime startup. Leave automatic runtime installs off if you prefer to validate a new build during a maintenance window.
- **Docker wrapper:** From an up-to-date checkout, run `bash denby/install.sh update-image` to install the fork's newest published image (`ghcr.io/palermostest25/t3code-docker:browser`), or pass a tag such as `0.28.17`. Set `T3_IMAGE_REPO=ghcr.io/dizys/t3code-docker` to use plain upstream instead. The command also refreshes `/opt/denby-t3/install.sh` and pins the image by digest. It refuses to start without room for the snapshot and the new image. While T3 is stopped it snapshots T3's state and the agents' configuration (the home's dot-folders, without caches and toolchains; projects and other folders are not copied) and restores only those if the signing-key and native session checks fail. A successful update keeps one backup and removes the old base image. Recreating the container discards anything written outside the mounts: its `/tmp`, packages installed with `sudo apt`, and `npm i -g` globals in `/opt/npm-global`. Recheck Google sign-in, Setup and a gateway from a clean browser after each update. `/opt/denby-t3/install.sh rollback-image` recovers an interrupted image update while its journal is present.
- **Fork:** Merge upstream changes into `main` when syncing the fork. The deployment lives under `denby/` on `main` and runs the published upstream image. Updating either T3 or the Docker image requires no rebuild of the fork. If the native auth contract changes, adjust the proxy and run the integration test before deploying it.

## Tests

Run the bridge tests with Node 24.

```sh
node --input-type=module -e 'console.log(await (await import("./denby/test.mjs")).run())'
bash -n denby/install.sh
```

Tests use signed fixtures and a mock T3 service, with real local HTTP and WebSocket proxy connections. Live Google sign-in and migrated data need to be checked on CT 137.
