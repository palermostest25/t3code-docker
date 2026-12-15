// Resilient HTTP client for talking to a Remote Dev Box agent daemon.
// Automatically retries transient connection errors (e.g. after VM reboot or
// brief network drop) with bounded exponential backoff.
import { baseUrlFor } from './store.mjs';

const RETRYABLE_STATUS = new Set([502, 503, 504]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRetryableError(error) {
  if (!error) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  const code = error.cause?.code || error.code || '';
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) {
    return true;
  }
  return /fetch failed|network|socket|reset|refused|timed out/i.test(String(error.message || ''));
}

export function createDevBoxClient(
  machine,
  { fetchImpl = fetch, maxRetries = 2, baseDelayMs = 350 } = {},
) {
  if (!machine?.host || !machine?.token) {
    throw new Error('Dev box client requires host and token.');
  }
  const baseUrl = baseUrlFor(machine);

  const request = async (
    endpoint,
    { method = 'GET', body = undefined, timeoutMs = 15000, retries = maxRetries, binary = false } = {},
  ) => {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = {
          Authorization: `Bearer ${machine.token}`,
          Accept: binary ? 'image/png, application/octet-stream, application/json' : 'application/json',
        };
        const init = { method, headers, signal: controller.signal };
        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(body);
        }
        const started = Date.now();
        const res = await fetchImpl(`${baseUrl}${endpoint}`, init);
        const latencyMs = Date.now() - started;

        if (RETRYABLE_STATUS.has(res.status) && attempt < retries) {
          lastError = new Error(`HTTP ${res.status} from ${machine.id}`);
          await sleep(baseDelayMs * (attempt + 1));
          continue;
        }

        if (binary) {
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            let parsed = null;
            try { parsed = JSON.parse(text); } catch { /* plain text */ }
            const err = new Error(parsed?.error || `Dev box '${machine.id}' returned HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          const arrayBuf = await res.arrayBuffer();
          return { res, buffer: Buffer.from(arrayBuf), latencyMs };
        }

        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
        if (!res.ok) {
          const err = new Error(data?.error || `Dev box '${machine.id}' returned HTTP ${res.status}`);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return { res, data, latencyMs };
      } catch (error) {
        lastError = error;
        if (attempt < retries && isRetryableError(error)) {
          await sleep(baseDelayMs * (attempt + 1));
          continue;
        }
        if (error?.name === 'AbortError') {
          const timeoutErr = new Error(`Timed out connecting to dev box '${machine.id}' (${baseUrl}) after ${timeoutMs}ms`);
          timeoutErr.code = 'timeout';
          throw timeoutErr;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error(`Failed to reach dev box '${machine.id}'`);
  };

  return {
    baseUrl,

    async health({ timeoutMs = 8000, retries = 1 } = {}) {
      const { data, latencyMs } = await request('/health', { timeoutMs, retries });
      return { ok: true, ...data, latencyMs };
    },

    async exec({ command, shell, cwd, env, timeoutMs = 120000 } = {}) {
      if (!command || typeof command !== 'string') {
        throw new Error('exec requires a non-empty command string.');
      }
      // Do not blindly retry non-idempotent shell commands if the request reached the host.
      const { data } = await request('/exec', {
        method: 'POST',
        body: { command, ...(shell ? { shell } : {}), ...(cwd ? { cwd } : {}), ...(env ? { env } : {}), timeoutMs },
        timeoutMs: timeoutMs + 10000,
        retries: 1,
      });
      return data;
    },

    async screenshot({ scale, x, y, width, height, timeoutMs = 20000 } = {}) {
      const params = new URLSearchParams();
      if (scale !== undefined && scale !== null) params.set('scale', String(scale));
      if (x !== undefined && x !== null) params.set('x', String(x));
      if (y !== undefined && y !== null) params.set('y', String(y));
      if (width !== undefined && width !== null) params.set('width', String(width));
      if (height !== undefined && height !== null) params.set('height', String(height));
      const qs = params.toString();
      const { res, buffer, latencyMs } = await request(`/screenshot${qs ? `?${qs}` : ''}`, {
        binary: true,
        timeoutMs,
      });
      return {
        ok: true,
        mimeType: res.headers.get('content-type') || 'image/png',
        buffer,
        base64: buffer.toString('base64'),
        bytes: buffer.length,
        screenWidth: Number(res.headers.get('x-screen-width')) || null,
        screenHeight: Number(res.headers.get('x-screen-height')) || null,
        imageWidth: Number(res.headers.get('x-image-width')) || null,
        imageHeight: Number(res.headers.get('x-image-height')) || null,
        latencyMs,
      };
    },

    async windows({ timeoutMs = 10000 } = {}) {
      const { data } = await request('/windows', { timeoutMs });
      return data;
    },

    async focusWindow({ title, pid, hwnd, action = 'focus', timeoutMs = 10000 } = {}) {
      const { data } = await request('/window/focus', {
        method: 'POST',
        body: { ...(title ? { title } : {}), ...(pid ? { pid } : {}), ...(hwnd ? { hwnd } : {}), action },
        timeoutMs,
      });
      return data;
    },

    async launchApp({ target, args = [], cwd, timeoutMs = 15000 } = {}) {
      if (!target || typeof target !== 'string') throw new Error('launchApp requires a target executable or URL.');
      const { data } = await request('/app/launch', {
        method: 'POST',
        body: { target, args, ...(cwd ? { cwd } : {}) },
        timeoutMs,
        retries: 1,
      });
      return data;
    },

    async mouse({ action, x, y, toX, toY, deltaX, deltaY, button, timeoutMs = 10000 } = {}) {
      const { data } = await request('/input/mouse', {
        method: 'POST',
        body: { action, x, y, toX, toY, deltaX, deltaY, button },
        timeoutMs,
        retries: 1,
      });
      return data;
    },

    async keyboard({ action, text, key, keys, delayMs, timeoutMs = 15000 } = {}) {
      const { data } = await request('/input/keyboard', {
        method: 'POST',
        body: { action, text, key, keys, delayMs },
        timeoutMs,
        retries: 1,
      });
      return data;
    },

    async uploadFile({ remotePath, buffer, mkdir = true, timeoutMs = 60000 } = {}) {
      const contentBase64 = Buffer.isBuffer(buffer) ? buffer.toString('base64') : Buffer.from(String(buffer ?? '')).toString('base64');
      const { data } = await request('/files/upload', {
        method: 'POST',
        body: { path: remotePath, contentBase64, mkdir },
        timeoutMs,
      });
      return data;
    },

    async downloadFile({ remotePath, maxBytes = 50 * 1024 * 1024, timeoutMs = 60000 } = {}) {
      const { data } = await request('/files/download', {
        method: 'POST',
        body: { path: remotePath, maxBytes },
        timeoutMs,
      });
      const buffer = Buffer.from(data.contentBase64 || '', 'base64');
      return { ...data, buffer };
    },

    async listFiles({ remotePath, timeoutMs = 15000 } = {}) {
      const { data } = await request('/files/list', {
        method: 'POST',
        body: { path: remotePath },
        timeoutMs,
      });
      return data;
    },

    async deleteFile({ remotePath, recursive = false, timeoutMs = 15000 } = {}) {
      const { data } = await request('/files/delete', {
        method: 'POST',
        body: { path: remotePath, recursive },
        timeoutMs,
        retries: 1,
      });
      return data;
    },
  };
}
