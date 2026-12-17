// Updates for a native install (t3code-web), where T3 Code runs as systemd
// services instead of in a container. This page runs as the t3 user, so it
// cannot install anything itself: it creates a request file that root's
// t3code-update-request.path watches, and reads what the updater reports.
//
//   $dir/status.json      written by install.sh: phase, installed, latest, ...
//   $dir/request/check    ask for a check
//   $dir/request/update   ask for the newest release to be installed
//
// The request folder is writable by t3's group but not listable; the updater
// deletes the request before it acts on it.

import * as fsp from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

export const NATIVE_UPDATE_ROUTES = ["/native/check", "/native/update"];

const PHASES = new Set(["unchecked", "checking", "current", "available", "updating", "updated", "failed"]);
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

const text = (value, max = 400) => (typeof value === "string" && value ? value.slice(0, max) : null);
const tag = (value) => (typeof value === "string" && TAG_RE.test(value) ? value : null);
const when = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null);

export function createNativeUpdates({ env = process.env, io = fsp } = {}) {
  const enabled = env.T3_NATIVE === "1";
  const dir = env.T3_NATIVE_UPDATE_DIR || "/var/lib/t3code-update";
  const requestDir = path.join(dir, "request");

  const exists = async (file) => {
    try { await io.access(file); return true; } catch { return false; }
  };

  /** What the Updates page shows, or null when this is not a native install. */
  const status = async () => {
    if (!enabled) return null;
    let report = {};
    try { report = JSON.parse(await io.readFile(path.join(dir, "status.json"), "utf8")) || {}; } catch {}
    let canRequest = true;
    try { await io.access(requestDir, constants.W_OK | constants.X_OK); } catch { canRequest = false; }
    const pending = (await exists(path.join(requestDir, "update"))) ? "update" : (await exists(path.join(requestDir, "check"))) ? "check" : null;
    const phase = PHASES.has(report.phase) ? report.phase : "unchecked";
    return {
      // A request waits for the path unit, which takes a moment to start it.
      phase: pending === "update" ? "updating" : pending === "check" ? "checking" : phase,
      pending,
      message: text(report.message),
      installed: tag(report.installed),
      latest: tag(report.latest),
      checkedAt: when(report.checkedAt),
      at: when(report.at),
      autoUpdate: typeof report.autoUpdate === "boolean" ? report.autoUpdate : null,
      canRequest,
    };
  };

  /** Asks root's updater for a "check" or an "update". */
  const request = async (kind) => {
    if (!enabled) return { http: 404, body: { ok: false, code: "unsupported", error: "This T3 Code is not a native install." } };
    if (kind !== "check" && kind !== "update") return { http: 400, body: { ok: false, code: "invalid", error: "Ask for a check or an update." } };
    const now = await status();
    if (now.phase === "updating") return { http: 409, body: { ok: false, code: "busy", error: "An update is already running." } };
    try {
      await io.writeFile(path.join(requestDir, kind), new Date().toISOString() + "\n", { mode: 0o640 });
    } catch (error) {
      return {
        http: 503,
        body: {
          ok: false,
          code: "unavailable",
          error: `Could not ask the updater (${error?.code || "error"}). As root, run: /usr/local/lib/t3code-native/install.sh update`,
        },
      };
    }
    return { http: 202, body: { ok: true, code: "requested", status: await status() } };
  };

  /**
   * Keeps the newest release known, so the update tag can show it: every
   * hour, asks for a check when the last one is older than maxAgeMs and
   * nothing is under way. Returns a stop function.
   */
  const startAutoCheck = ({ everyMs = 60 * 60_000, maxAgeMs = 3 * 60 * 60_000, firstMs = 2 * 60_000, now = Date.now } = {}) => {
    if (!enabled) return () => {};
    const tick = async () => {
      try {
        const s = await status();
        if (!s.canRequest || s.pending || s.phase === "checking" || s.phase === "updating") return;
        const last = Date.parse(s.checkedAt || "");
        if (Number.isFinite(last) && now() - last < maxAgeMs) return;
        await request("check");
      } catch {}
    };
    const first = setTimeout(tick, firstMs);
    const timer = setInterval(tick, everyMs);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  };

  return { enabled, status, request, startAutoCheck };
}
