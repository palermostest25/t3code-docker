import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { accessServer, nativeSession, verifier } from './access.mjs';

export async function run({ network = true } = {}) {
  const issuer = 'https://example.cloudflareaccess.com';
  const audience = 'fixture-app';
  const origin = 'https://t3.denby.dev';
  const now = Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = body => Buffer.from(JSON.stringify(body)).toString('base64url');
  function jwt(change = {}, header = {}) {
    const body = encode({ alg: 'RS256', kid: 'key1', ...header }) + '.' + encode({
      iss: issuer, aud: [audience], sub: 'user1', email: 'owner@example.com',
      exp: now + 3600, iat: now, ...change,
    });
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  }

  let keyFetches = 0;
  const authorize = verifier({
    issuer, audience, emails: new Set(['owner@example.com']),
    fetchImpl: async url => {
      assert.equal(url, issuer + '/cdn-cgi/access/certs');
      keyFetches++;
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key1' }] });
    },
  });
  const token = jwt();
  assert.equal((await authorize(token)).sub, 'user1');
  for (const candidate of [undefined, 'junk', jwt({ iss: 'https://another.example' }),
    jwt({ aud: ['another-app'] }), jwt({ email: 'other@example.com' }), jwt({ sub: '' }),
    jwt({ exp: now - 1 }), jwt({ nbf: now + 600 }), jwt({}, { kid: 'unknown' }),
    jwt({}, { alg: 'none' }), jwt().replace(/\.[^.]+$/, '.invalidsignature')]) {
    assert.equal(await authorize(candidate), null);
  }
  assert.equal(keyFetches, 1);

  let grantCalls = 0;
  const ensureSession = nativeSession({
    upstream: 'http://t3:8080', origin, setupKey: 'private-fixture',
    fetchImpl: async (url, options) => {
      switch (new URL(url).pathname) {
        case '/api/auth/session':
          return Response.json({ authenticated: options.headers.cookie === 't3_session_fixture=yes' });
        case '/__setup/pair':
          grantCalls++;
          assert.equal(options.headers['x-t3-setup-key'], 'private-fixture');
          assert.equal(JSON.parse(options.body).ttl, '1m');
          return Response.json({ pairUrl: origin + '/pair#token=once' });
        case '/api/auth/browser-session':
          assert.equal(JSON.parse(options.body).credential, 'once');
          assert.equal(options.headers['x-forwarded-proto'], 'https');
          return Response.json({}, { headers: {
            'set-cookie': 't3_session_fixture=yes; Path=/; HttpOnly; SameSite=Lax',
          } });
        default: assert.fail('Unknown upstream route');
      }
    },
  });
  assert.equal(JSON.stringify(await ensureSession()), JSON.stringify({
    session: { authenticated: true },
    setCookies: ['t3_session_fixture=yes; Path=/; HttpOnly; SameSite=Lax; Secure'],
  }));
  assert.equal(JSON.stringify(await ensureSession('CF_Authorization=private; t3_session_fixture=yes')), JSON.stringify({
    session: { authenticated: true }, setCookies: [],
  }));
  assert.equal(grantCalls, 1);
  if (!network) return 'PASS: signed JWT allowlist and rejection cases, native session issuance and reuse';

  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const target = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.end(JSON.stringify({ url: req.url, headers: req.headers, upload: Buffer.concat(chunks).toString() }));
    });
  });
  target.on('upgrade', (req, socket) => {
    assert.equal(req.headers['cf-access-jwt-assertion'], undefined);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nfixture');
  });
  const targetPort = await listen(target);
  const proxy = accessServer({ origin, upstream: 'http://127.0.0.1:' + targetPort, authorize, ensureSession });
  try {
    const port = await listen(proxy);
    const http = 'http://127.0.0.1:' + port;
    const host = { host: 't3.denby.dev' };
    const valid = { ...host, 'cf-access-jwt-assertion': token };
    const httpRequest = (url, { headers, method = 'GET', body } = {}) =>
      new Promise((resolve, reject) => {
        const req = request(url, { headers, method }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
            status: res.statusCode,
            headers: Object.entries(res.headers).flatMap(([key, value]) =>
              (Array.isArray(value) ? value : [value]).map(item => [key, item])),
          })));
        });
        req.on('error', reject);
        req.end(body);
      });
    assert.equal((await httpRequest(http, { headers: host })).status, 401);
    assert.equal((await httpRequest(http + '/__setup/', { headers: host })).status, 401);
    assert.equal((await httpRequest(http, { headers: { ...valid, host: 'wrong.test' } })).status, 403);
    assert.equal((await httpRequest(http, { method: 'POST', headers: { ...valid, origin: 'https://evil.test' } })).status, 403);
    const session = await httpRequest(http + '/api/auth/session', { headers: valid });
    assert.equal(session.status, 200);
    assert.match(session.headers.get('set-cookie'), /HttpOnly.*Secure/);
    assert.equal((await session.json()).authenticated, true);

    const result = await httpRequest(http + '/__setup/passthrough?x=1', {
      method: 'POST', body: 'uploaded data', headers: { ...valid, origin,
        cookie: 'CF_Authorization=private; t3_session_fixture=yes',
        'x-forwarded-proto': 'http', 'x-t3-setup-key': 'injected' },
    }).then(response => response.json());
    assert.equal(result.url, '/__setup/passthrough?x=1');
    assert.equal(result.upload, 'uploaded data');
    assert.equal(result.headers['cf-access-jwt-assertion'], undefined);
    assert.equal(result.headers['x-t3-setup-key'], undefined);
    assert.equal(result.headers['x-forwarded-proto'], 'https');
    assert.equal(result.headers.cookie, 't3_session_fixture=yes');

    async function handshake(assertion, cookie, targetPort = port) {
      const client = connect(targetPort, '127.0.0.1');
      client.setTimeout(3000, () => client.destroy(Error('Websocket handshake timed out')));
      await once(client, 'connect');
      client.write('GET /ws HTTP/1.1\r\nHost: t3.denby.dev\r\nOrigin: ' + origin +
        '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        (assertion ? 'Cf-Access-Jwt-Assertion: ' + assertion + '\r\n' : '') +
        (cookie ? 'Cookie: ' + cookie + '\r\n' : '') + '\r\n');
      const chunks = [];
      for await (const chunk of client) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    }
    assert.match(await handshake(), /^HTTP\/1.1 403/);
    assert.match(await handshake(token), /^HTTP\/1.1 101[\s\S]*fixture$/);

    let passwordTime = Date.now();
    const gated = accessServer({
      origin, upstream: 'http://127.0.0.1:' + targetPort, authorize, ensureSession,
      password: 'fixture-secret', setupKey: 'fixture-signing-key', now: () => passwordTime,
    });
    try {
      const gatedPort = await listen(gated);
      const base = 'http://127.0.0.1:' + gatedPort;
      const login = '/__access_unlock';
      const submit = (password, path = login, source = origin) => httpRequest(base + path, {
        method: 'POST', body: new URLSearchParams({ password }).toString(),
        headers: { ...valid, origin: source, 'content-type': 'application/x-www-form-urlencoded' },
      });
      const redirect = await httpRequest(base + '/project?x=1', {headers: { ...valid, accept: 'text/html' }});
      assert.equal(redirect.status, 303);
      assert.equal(redirect.headers.get('location'), login + '?next=%2Fproject%3Fx%3D1');
      const page = await httpRequest(base + redirect.headers.get('location'), { headers: valid });
      assert.match(await page.text(), /Unlock T3 Code/);
      assert.equal((await httpRequest(base + login, { headers: host })).status, 401);
      assert.equal((await httpRequest(base + '/api/auth/session', { headers: valid })).status, 401);
      assert.match(await handshake(token, undefined, gatedPort), /^HTTP\/1.1 403/);
      assert.equal((await submit('fixture-secret', login, 'https://evil.test')).status, 403);
      for (let i = 0; i < 5; i++) assert.equal((await submit('wrong')).status, 401);
      assert.equal((await submit('fixture-secret')).status, 429);

      passwordTime += 61_000;
      const unlocked = await submit('fixture-secret', login + '?next=%2F__setup%3Fx%3D1');
      assert.equal(unlocked.status, 303);
      assert.equal(unlocked.headers.get('location'), '/__setup?x=1');
      const rawCookie = unlocked.headers.get('set-cookie');
      assert.match(rawCookie, /^__Host-t3-webui=.*; Secure; HttpOnly; SameSite=Strict; Max-Age=1800$/);
      const cookie = rawCookie.split(';', 1)[0];
      const app = await httpRequest(base + '/project', { headers: { ...valid, cookie } });
      assert.equal(app.status, 200);
      assert.equal((await app.json()).headers.cookie, '');
      assert.equal((await httpRequest(base + '/api/auth/session', { headers: { ...valid, cookie } })).status, 200);
      assert.equal((await httpRequest(base + '/project', { headers: { ...host, cookie } })).status, 401);
      const sameEmailDifferentSubject = jwt({ sub: 'other-subject' });
      assert.equal((await httpRequest(base + '/project', {
        headers: { ...host, cookie, 'cf-access-jwt-assertion': sameEmailDifferentSubject },
      })).status, 401);
      assert.match(await handshake(token, cookie, gatedPort), /^HTTP\/1.1 101/);
      assert.equal((await submit('fixture-secret', login + '?next=%2F%2Fevil.test')).headers.get('location'), '/');
      passwordTime += 1_800_000;
      assert.equal((await httpRequest(base + '/api/auth/session', { headers: { ...valid, cookie } })).status, 401);
      assert.match(await handshake(token, cookie, gatedPort), /^HTTP\/1.1 403/);
    } finally {
      gated.closeAllConnections();
      await new Promise(resolve => gated.close(resolve));
    }

  } finally {
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise(resolve => proxy.close(resolve)),
      new Promise(resolve => target.close(resolve))]);
  }
  return 'PASS: signed JWT allowlist and rejection cases, native session exchange/reuse, authenticated HTTP uploads, direct-bypass rejection, WebSocket upgrades and optional password expiry';
}
