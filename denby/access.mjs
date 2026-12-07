import { Buffer } from 'node:buffer';
import { createPublicKey, verify } from 'node:crypto';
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

export function accessServer({ origin, upstream, authorize, ensureSession }) {
  const target = new URL(upstream);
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
    result.cookie = cookies(req.headers.cookie, part => !/^CF_/i.test(part));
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
      if (!await authorize(req.headers['cf-access-jwt-assertion'])) {
        return reply(res, 401, 'Sign in through Cloudflare Access at ' + origin);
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
          Math.max(0, Math.min(2_147_483_647, claim.exp * 1000 - Date.now())));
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
  const { ACCESS_TEAM, ACCESS_AUD, ACCESS_EMAILS, T3_SETUP_KEY, SELF_TEST } = process.env;
  const origin = process.env.PUBLIC_ORIGIN ?? '';
  const upstream = 'http://t3:8080';
  const emails = new Set((ACCESS_EMAILS ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean));
  if (!/^https:\/\/(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]*$/.test(origin) ||
      !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(ACCESS_TEAM ?? '') ||
      !/^[a-f\d]{64}$/.test(ACCESS_AUD ?? '') || emails.size === 0 ||
      ![...emails].every(email => /^[^\s,@]+@[^\s,@]+$/.test(email)) ||
      !/^[a-f\d]{64}$/.test(T3_SETUP_KEY ?? '')) throw Error('Invalid Access configuration');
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
    accessServer({ origin, upstream, authorize, ensureSession }).listen(8081, '0.0.0.0');
  }
}
