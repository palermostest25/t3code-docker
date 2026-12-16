import { Buffer } from 'node:buffer';
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { createServer, request } from 'node:http';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';

const SESSION = /^t3_session(?:_[\w-]+)?=/;
const MAX_TOKEN = 12_000;
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

export function verifier({ issuer, audience, emails, fetchImpl = fetch, now = Date.now }) {
  let keys = new Map();
  let refreshed = -Infinity;
  let pending;
  async function refresh() {
    if (!pending) {
      refreshed = now();
      pending = (async () => {
        const response = await fetchImpl(issuer + '/cdn-cgi/access/certs', {
          redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw Error('Signing keys unavailable');
        const body = await response.json();
        keys = new Map(body.keys.filter(key => key.kty === 'RSA' && typeof key.kid === 'string')
          .map(key => [key.kid, createPublicKey({ key, format: 'jwk' })]));
      })().finally(() => { pending = undefined; });
    }
    await pending;
  }

  return async token => {
    if (typeof token !== 'string' || token.length > MAX_TOKEN) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) return null;
    try {
      const [header, claim] = parts.slice(0, 2).map(part =>
        JSON.parse(Buffer.from(part, 'base64url').toString()));
      const seconds = Math.floor(now() / 1000);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
          claim.iss !== issuer || !Array.isArray(claim.aud) || !claim.aud.includes(audience) ||
          !Number.isSafeInteger(claim.exp) || claim.exp <= seconds ||
          !Number.isSafeInteger(claim.iat) || claim.iat > seconds + 30 ||
          (claim.nbf !== undefined && (!Number.isSafeInteger(claim.nbf) || claim.nbf > seconds)) ||
          typeof claim.sub !== 'string' || !claim.sub ||
          typeof claim.email !== 'string' || !emails.has(claim.email.toLowerCase())) return null;
      const age = now() - refreshed;
      if (pending || age >= 3_600_000 || (!keys.has(header.kid) && age >= 30_000)) await refresh();
      const key = keys.get(header.kid);
      if (!key || !verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')),
        key, Buffer.from(parts[2], 'base64url'))) return null;
      return claim;
    } catch {
      return null;
    }
  };
}

function cookies(header, predicate) {
  return (header ?? '').split(';').map(part => part.trim()).filter(predicate).join('; ');
}

export function nativeSession({ upstream, origin, setupKey, fetchImpl = fetch }) {
  async function call(path, options = {}) {
    return fetchImpl(upstream + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json', host: new URL(origin).host,
        'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https',
        ...options.headers },
    });
  }

  async function check(cookie) {
    const response = await call('/api/auth/session', { headers: { cookie } });
    if (!response.ok) throw Error('T3 session check failed');
    return response.json();
  }

  return async (cookie = '', userAgent = '') => {
    const current = await check(cookies(cookie, part => SESSION.test(part)));
    if (current.authenticated === true) return { session: current, setCookies: [] };
    if (current.authenticated !== false) throw Error('Invalid T3 session response');

    const grant = await call('/__setup/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-t3-setup-key': setupKey },
      body: JSON.stringify({ ttl: '1m', label: 'Cloudflare Access browser sign-in' }),
    });
    if (!grant.ok) throw Error('T3 could not issue a browser grant');
    const pairUrl = new URL((await grant.json()).pairUrl);
    const credential = new URLSearchParams(pairUrl.hash.slice(1)).get('token');
    if (pairUrl.origin !== origin || pairUrl.pathname !== '/pair' || !credential)
      throw Error('Unexpected T3 grant format');

    const exchange = await call('/api/auth/browser-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'user-agent': userAgent },
      body: JSON.stringify({ credential }),
    });
    if (!exchange.ok) throw Error('T3 could not redeem the browser grant');
    await exchange.arrayBuffer();
    const setCookies = exchange.headers.getSetCookie().filter(value => SESSION.test(value));
    const values = setCookies.map(value => value.split(';', 1)[0]).join('; ');
    if (!values || setCookies.some(value => /;\s*Domain=/i.test(value) ||
        !/;\s*HttpOnly(?:;|$)/i.test(value) || !/;\s*Path=\/(?:;|$)/i.test(value)))
      throw Error('Unexpected T3 browser cookie');
    const session = await check(values);
    if (session.authenticated !== true) throw Error('T3 did not recognize its new session');
    return { session, setCookies: setCookies.map(value =>
      /;\s*Secure(?:;|$)/i.test(value) ? value : value + '; Secure') };
  };
}

function headersFor(source) {
  const headers = { ...source };
  for (const name of (headers.connection ?? '').split(',')) delete headers[name.trim().toLowerCase()];
  for (const name of HOP) delete headers[name];
  return headers;
}


const LOGIN_PATH = '/__access_unlock';
const PASSWORD_COOKIE = '__Host-t3-webui';
const PASSWORD_SESSION_SECONDS = 30 * 60;

function passwordGate({ origin, password, setupKey, now }) {
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest(password);
  const signingKey = createHmac('sha256', setupKey).update('t3-webui-password\0').update(expected).digest();
  const attempts = new Map();
  const seconds = () => Math.floor(now() / 1000);
  const signature = (claim, expires) => createHmac('sha256', signingKey)
    .update(JSON.stringify([origin, claim.sub, expires])).digest();

  function expiry(req, claim) {
    const entry = cookies(req.headers.cookie, part => part.startsWith(PASSWORD_COOKIE + '='));
    const token = entry.slice(PASSWORD_COOKIE.length + 1);
    const [end, mac] = token.split('.');
    if (!/^\d{1,12}$/.test(end ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(mac ?? '') ||
        token !== end + '.' + mac || Number(end) <= seconds()) return 0;
    return timingSafeEqual(signature(claim, end), Buffer.from(mac, 'base64url')) ? Number(end) : 0;
  }

  function destination(raw) {
    if (!raw?.startsWith('/') || raw.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(raw)) return '/';
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.pathname === LOGIN_PATH) return '/';
    return url.pathname.startsWith('//') ? '/' : url.pathname + url.search;
  }

  function form(res, status, next, message = '', retryAfter) {
    const nonce = randomBytes(18).toString('base64');
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
      '<meta name="color-scheme" content="light dark"><title>Unlock T3 Code</title>' +
      '<style nonce="' + nonce + '">' +
      ':root{color-scheme:light dark;--background:#fafafa;--surface:#fff;--text:#18181b;' +
      '--muted:#71717a;--border:#e4e4e7;--input:#fafafa;--accent:#2563eb;--accent-hover:#1d4ed8;' +
      '--error:#b91c1c;--error-surface:#fef2f2;--error-border:#fecaca}' +
      '@media(prefers-color-scheme:dark){:root{--background:#09090b;--surface:#111113;--text:#fafafa;' +
      '--muted:#a1a1aa;--border:#27272a;--input:#18181b;--accent:#3b82f6;--accent-hover:#60a5fa;' +
      '--error:#fca5a5;--error-surface:#271415;--error-border:#542326}}' +
      '*{box-sizing:border-box}html{height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;' +
      'background:var(--background);color:var(--text);-webkit-text-size-adjust:100%}' +
      'body{margin:0;min-height:100%;min-height:100svh;display:grid;grid-template-rows:auto 1fr}' +
      '.brand{padding:calc(24px + env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) 24px max(24px,env(safe-area-inset-left));' +
      'font-size:15px;line-height:20px;font-weight:600;letter-spacing:-.35px}' +
      'main{display:grid;place-items:center;padding:24px max(20px,env(safe-area-inset-right)) max(80px,env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left))}' +
      '.card{width:100%;max-width:400px;padding:28px;background:var(--surface);border:1px solid var(--border);' +
      'border-radius:16px;box-shadow:0 4px 24px rgb(0 0 0 / 4%)}' +
      'h1{margin:0;font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.7px}' +
      '.description{margin:8px 0 28px;color:var(--muted);font-size:14px;line-height:21px}' +
      'label{display:block;margin:0 0 8px;font-size:13px;line-height:20px;font-weight:500}' +
      'input,button{font:inherit;width:100%;min-height:46px;border-radius:8px}' +
      'input{display:block;min-width:0;padding:11px 12px;background:var(--input);border:1px solid var(--border);' +
      'color:var(--text);font-size:16px;line-height:22px;outline:none}' +
      'input:focus-visible{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}' +
      'input[aria-invalid=true]{border-color:var(--error)}' +
      'button{display:block;margin-top:16px;padding:11px 16px;border:1px solid transparent;background:var(--accent);' +
      'color:#fff;font-size:14px;line-height:22px;font-weight:600;cursor:pointer;transition:background 120ms}' +
      'button:hover{background:var(--accent-hover)}button:focus-visible{outline:2px solid var(--accent);outline-offset:3px}' +
      '.error{margin:16px 0;padding:10px 12px;border:1px solid var(--error-border);border-radius:8px;' +
      'background:var(--error-surface);color:var(--error);font-size:13px;line-height:20px;overflow-wrap:anywhere}' +
      '@media(max-width:480px){.card{padding:24px}main{padding-bottom:max(64px,env(safe-area-inset-bottom))}}' +
      '@media(prefers-reduced-motion:reduce){button{transition:none}}' +
      '</style></head><body><header class="brand">T3 Code</header><main>' +
      '<section class="card" aria-labelledby="unlock-title"><h1 id="unlock-title">Unlock T3 Code</h1>' +
      '<p class="description">Enter your WebUI password to continue.</p>' +
      (message ? '<p class="error" id="unlock-error" role="alert">' + message + '</p>' : '') +
      '<form method="post" action="' + LOGIN_PATH + '?next=' + encodeURIComponent(next) + '">' +
      '<label for="webui-password">Password</label>' +
      '<input id="webui-password" type="password" name="password" autocomplete="current-password" required' +
      (message ? ' aria-invalid="true" aria-describedby="unlock-error"' : '') + '>' +
      '<button type="submit">Unlock</button></form></section></main></body></html>';
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'nonce-" + nonce +
        "'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      'referrer-policy': 'same-origin',
      ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}),
    });
    res.end(html);
  }

  async function unlock(req, res, claim, url) {
    const next = destination(url.searchParams.get('next'));
    if (req.method === 'GET') return form(res, 200, next);
    if (req.method !== 'POST' || req.headers.origin !== origin ||
        req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      return form(res, 403, next, 'Request denied.');
    }
    const identity = claim.email.toLowerCase();
    const current = seconds();
    if (attempts.size >= 1024) {
      for (const [name, item] of attempts) if (item.until <= current) attempts.delete(name);
      if (!attempts.has(identity) && attempts.size >= 1024) return form(res, 429, next, 'Try again shortly.', 60);
    }
    let attempt = attempts.get(identity);
    if (!attempt || attempt.until <= current) {
      attempt = { count: 0, until: current + 60 };
      attempts.set(identity, attempt);
    }
    if (attempt.count >= 5) return form(res, 429, next, 'Too many attempts. Try again shortly.', attempt.until - current);
    attempt.count++;

    const chunks = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > 4096) {
        req.resume();
        return form(res, 413, next, 'The password submission is too large.');
      }
      chunks.push(chunk);
    }
    const received = new URLSearchParams(Buffer.concat(chunks).toString()).get('password');
    if (received === null || !timingSafeEqual(expected, digest(received))) {
      return form(res, 401, next, 'Incorrect password.');
    }
    attempts.delete(identity);
    const end = String(seconds() + PASSWORD_SESSION_SECONDS);
    const token = end + '.' + signature(claim, end).toString('base64url');
    res.writeHead(303, {
      location: next, 'cache-control': 'no-store',
      'set-cookie': PASSWORD_COOKIE + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + PASSWORD_SESSION_SECONDS,
    });
    res.end();
  }

  return { expiry, unlock, destination };
}

export function accessServer({ origin, upstream, authorize, ensureSession, password = '', setupKey, now = Date.now }) {
  const target = new URL(upstream);
  const gate = password ? passwordGate({ origin, password, setupKey, now }) : null;
  const hostname = new URL(origin).host;
  const validTarget = req => req.headers.host === hostname &&
    req.url?.startsWith('/') && !req.url.startsWith('//') && !req.url.includes('\\');

  function headers(req) {
    const result = headersFor(req.headers);
    for (const name of Object.keys(result)) {
      if (/^(?:cf-|x-forwarded-|x-real-ip$|forwarded$|x-t3-setup-key$)/i.test(name)) delete result[name];
    }
    result.host = hostname;
    result['x-forwarded-host'] = hostname;
    result['x-forwarded-proto'] = 'https';
    result.cookie = cookies(req.headers.cookie, part => !/^CF_/i.test(part) && !part.startsWith(PASSWORD_COOKIE + '='));
    return result;
  }

  function reply(res, status, body) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  // Permit a normal cross-site top-level navigation (bookmarks and links).
  // State-changing requests and websocket handshakes must obey same-origin.
  function valid(req, upgrade = false) {
    const safe = !upgrade && ['GET', 'HEAD'].includes(req.method);
    const navigation = safe && req.headers['sec-fetch-mode'] === 'navigate';
    if (!validTarget(req) || (req.headers.origin && req.headers.origin !== origin)) return false;
    if (upgrade) return req.headers.origin === origin;
    return navigation || !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']);
  }

  const server = createServer(async (req, res) => {
    try {
      if (!valid(req)) return reply(res, 403, 'Request denied');
      const claim = await authorize(req.headers['cf-access-jwt-assertion']);
      if (!claim) {
        return reply(res, 401, 'Sign in through Cloudflare Access at ' + origin);
      }
      if (gate) {
        const url = new URL(req.url, origin);
        if (url.pathname === LOGIN_PATH) return await gate.unlock(req, res, claim, url);
        if (!gate.expiry(req, claim)) {
          if (req.method === 'GET' && (req.headers['sec-fetch-mode'] === 'navigate' ||
              req.headers.accept?.includes('text/html'))) {
            res.writeHead(303, { location: LOGIN_PATH + '?next=' + encodeURIComponent(gate.destination(req.url)),
              'cache-control': 'no-store' });
            return res.end();
          }
          return reply(res, 401, 'Unlock T3 Code in your browser.');
        }
      }
      if (req.method === 'GET' && req.url.split('?')[0] === '/api/auth/session') {
        const { session, setCookies } = await ensureSession(req.headers.cookie, req.headers['user-agent']);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
          ...(setCookies.length ? { 'set-cookie': setCookies } : {}) });
        return res.end(JSON.stringify(session));
      }

      const forward = request(target, { path: req.url, method: req.method, headers: headers(req) },
        incoming => {
          res.writeHead(incoming.statusCode, headersFor(incoming.headers));
          pipeline(incoming, res, () => {});
        });
      forward.on('error', () => {
        if (res.headersSent) res.destroy();
        else reply(res, 502, 'T3 is unavailable');
      });
      res.on('close', () => forward.destroy());
      req.on('aborted', () => forward.destroy());
      req.pipe(forward);
    } catch {
      if (!res.headersSent) reply(res, 503, 'T3 sign-in is temporarily unavailable');
      else res.destroy();
    }
  });

  server.on('upgrade', async (req, client, head) => {
    client.on('error', () => client.destroy());
    client.pause();
    const reject = () => client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    try {
      if (!valid(req, true) || req.headers.upgrade?.toLowerCase() !== 'websocket') return reject();
      const claim = await authorize(req.headers['cf-access-jwt-assertion']);
      if (!claim || client.destroyed) return reject();
      const unlockedUntil = gate ? gate.expiry(req, claim) : Infinity;
      if (!unlockedUntil) return reject();
      const forward = request(target, {
        path: req.url, method: 'GET', headers: { ...headers(req), connection: 'Upgrade', upgrade: 'websocket' },
      });
      forward.setTimeout(15_000, () => forward.destroy());
      forward.on('error', reject);
      forward.on('response', incoming => { incoming.resume(); reject(); });
      client.on('close', () => forward.destroy());
      forward.on('upgrade', (incoming, peer, buffered) => {
        peer.setTimeout(0);
        peer.on('error', () => client.destroy());
        const expire = setTimeout(() => client.destroy(),
          Math.max(0, Math.min(2_147_483_647, Math.min(claim.exp, unlockedUntil) * 1000 - now())));
        client.on('close', () => { clearTimeout(expire); peer.destroy(); });
        peer.on('close', () => client.destroy());
        const raw = incoming.rawHeaders;
        let handshake = 'HTTP/1.1 101 Switching Protocols\r\n';
        for (let index = 0; index < raw.length; index += 2) handshake += raw[index] + ': ' + raw[index + 1] + '\r\n';
        client.write(handshake + '\r\n');
        if (buffered.length) client.write(buffered);
        if (head.length) peer.write(head);
        peer.pipe(client);
        client.pipe(peer);
        client.resume();
      });
      forward.end();
    } catch {
      reject();
    }
  });
  return server;
}

if (typeof process !== 'undefined' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ACCESS_TEAM, ACCESS_AUD, ACCESS_EMAILS, T3_SETUP_KEY, T3_WEBUI_PASSWORD, SELF_TEST } = process.env;
  const origin = process.env.PUBLIC_ORIGIN ?? '';
  // Compose reaches T3 by service name; a native install sets 127.0.0.1:8080.
  const upstream = process.env.ACCESS_UPSTREAM || 'http://t3:8080';
  const listenHost = process.env.ACCESS_LISTEN_HOST || '0.0.0.0';
  const listenPort = Number(process.env.ACCESS_LISTEN_PORT || 8081);
  const emails = new Set((ACCESS_EMAILS ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean));
  if (!/^https:\/\/(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]*$/.test(origin) ||
      !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(ACCESS_TEAM ?? '') ||
      !/^[a-f\d]{64}$/.test(ACCESS_AUD ?? '') || emails.size === 0 ||
      ![...emails].every(email => /^[^\s,@]+@[^\s,@]+$/.test(email)) ||
      !/^[a-f\d]{64}$/.test(T3_SETUP_KEY ?? '') || !/^http:\/\/[^/\s]+$/.test(upstream) ||
      !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw Error('Invalid Access configuration');
  const issuer = 'https://' + ACCESS_TEAM + '.cloudflareaccess.com';
  const ensureSession = nativeSession({ upstream, origin, setupKey: T3_SETUP_KEY });
  if (SELF_TEST === '1') {
    const keys = await fetch(issuer + '/cdn-cgi/access/certs', { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!keys.ok || !(await keys.json()).keys?.length) throw Error('Access signing keys unavailable');
    const { session } = await ensureSession();
    if (!session.authenticated) throw Error('Native session test failed');
    console.log('Access signing keys and native browser sessions verified');
  } else {
    const authorize = verifier({ issuer, audience: ACCESS_AUD, emails });
    accessServer({ origin, upstream, authorize, ensureSession,
      password: T3_WEBUI_PASSWORD, setupKey: T3_SETUP_KEY }).listen(listenPort, listenHost);
  }
}
