import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createNativeUpdates } from '../docker/setup/native-update.mjs';

const fixture = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 't3-native-update-'));
  await fs.mkdir(path.join(dir, 'request'));
  return dir;
};

test('a container has no native updater', async () => {
  const updates = createNativeUpdates({ env: {} });
  assert.equal(await updates.status(), null);
  assert.equal((await updates.request('update')).http, 404);
});

test('the page reads what the updater reports, and only what it expects', async () => {
  const dir = await fixture();
  try {
    const updates = createNativeUpdates({ env: { T3_NATIVE: '1', T3_NATIVE_UPDATE_DIR: dir } });
    assert.deepEqual(
      { phase: (await updates.status()).phase, canRequest: (await updates.status()).canRequest },
      { phase: 'unchecked', canRequest: true },
      'no report yet',
    );
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({
      phase: 'available', installed: 'native-1', latest: 'native-2', checkedAt: '2026-12-17T01:00:00Z', autoUpdate: false,
      message: 'x'.repeat(1000),
    }));
    const s = await updates.status();
    assert.equal(s.phase, 'available');
    assert.equal(s.installed, 'native-1');
    assert.equal(s.latest, 'native-2');
    assert.equal(s.autoUpdate, false);
    assert.equal(s.message.length, 400);
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ phase: 'rm -rf', installed: '<script>', latest: 'a b', checkedAt: 'soon' }));
    const odd = await updates.status();
    assert.deepEqual([odd.phase, odd.installed, odd.latest, odd.checkedAt], ['unchecked', null, null, null]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('asking for an update leaves a request for root, and a second one waits', async () => {
  const dir = await fixture();
  try {
    const updates = createNativeUpdates({ env: { T3_NATIVE: '1', T3_NATIVE_UPDATE_DIR: dir } });
    assert.equal((await updates.request('reboot')).http, 400);
    const first = await updates.request('update');
    assert.equal(first.http, 202);
    assert.ok(await fs.stat(path.join(dir, 'request', 'update')));
    assert.equal(first.body.status.phase, 'updating', 'shown as started at once');
    assert.equal(first.body.status.pending, 'update');
    assert.equal((await updates.request('check')).http, 409, 'no second request while one is under way');
    await fs.rm(path.join(dir, 'request', 'update'));
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ phase: 'updating' }));
    assert.equal((await updates.request('update')).http, 409, 'nor while the updater reports one running');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('without the request folder the page says how to finish the setup', async () => {
  const dir = await fixture();
  try {
    await fs.rm(path.join(dir, 'request'), { recursive: true });
    const updates = createNativeUpdates({ env: { T3_NATIVE: '1', T3_NATIVE_UPDATE_DIR: dir } });
    assert.equal((await updates.status()).canRequest, false);
    const res = await updates.request('check');
    assert.equal(res.http, 503);
    assert.match(res.body.error, /install\.sh update/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('it checks on its own when the last check is old, and leaves a recent one alone', async () => {
  const dir = await fixture();
  try {
    const updates = createNativeUpdates({ env: { T3_NATIVE: '1', T3_NATIVE_UPDATE_DIR: dir } });
    const at = Date.parse('2026-12-17T12:00:00Z');
    const wait = () => new Promise(resolve => setTimeout(resolve, 60));
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ phase: 'current', checkedAt: '2026-12-17T11:00:00Z' }));
    let stop = updates.startAutoCheck({ firstMs: 5, everyMs: 1000, now: () => at });
    await wait(); stop();
    await assert.rejects(fs.stat(path.join(dir, 'request', 'check')), 'an hour-old check is recent enough');
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ phase: 'current', checkedAt: '2026-12-17T06:00:00Z' }));
    stop = updates.startAutoCheck({ firstMs: 5, everyMs: 1000, now: () => at });
    await wait(); stop();
    assert.ok(await fs.stat(path.join(dir, 'request', 'check')), 'a six-hour-old check is redone');
    await fs.rm(path.join(dir, 'request', 'check'));
    await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({ phase: 'updating' }));
    stop = updates.startAutoCheck({ firstMs: 5, everyMs: 1000, now: () => at });
    await wait(); stop();
    await assert.rejects(fs.stat(path.join(dir, 'request', 'check')), 'never during an update');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
