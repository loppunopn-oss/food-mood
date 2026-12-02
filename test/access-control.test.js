import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAccessControl } from '../access-control.js';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'food-mood-access-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { filePath: join(directory, 'access.json'), ...options };
}

test('invite is unique, one-time, expires after seven days, and membership survives restart', async (t) => {
  let now = Date.UTC(2026, 11, 3);
  const config = await fixture(t, { ownerId: 9001, now: () => now });
  const first = createAccessControl(config);
  const invite = await first.createInvite();
  assert.equal(invite.expiresAt - now, 7 * 24 * 60 * 60 * 1000);
  assert.equal(await first.redeemInvite(invite.token, 42), true);
  assert.equal(await first.redeemInvite(invite.token, 43), false);
  const restarted = createAccessControl(config);
  assert.equal(await restarted.isAuthorized(42), true);
  assert.equal(await restarted.isAuthorized(43), false);
  assert.equal(await restarted.isAuthorized(9001), true);
  const expiring = await restarted.createInvite();
  now += 7 * 24 * 60 * 60 * 1000;
  assert.equal(await restarted.redeemInvite(expiring.token, 44), false);
});

test('daily user and shared AI quotas serialize concurrent reservations and persist', async (t) => {
  const config = await fixture(t, { ownerId: 9001, userDailyLimit: 30, aiDailyLimit: 17 });
  const access = createAccessControl(config);
  const userResults = await Promise.all(Array.from({ length: 60 }, () => access.consumeRequest(42)));
  assert.equal(userResults.filter(({ allowed }) => allowed).length, 30);
  assert.equal((await access.consumeRequest(9001)).allowed, true);
  const aiResults = await Promise.all(Array.from({ length: 50 }, () => access.consumeAiCall()));
  assert.equal(aiResults.filter(Boolean).length, 17);
  const restarted = createAccessControl(config);
  assert.equal((await restarted.consumeRequest(42)).allowed, false);
  assert.equal(await restarted.consumeAiCall(), false);
});

test('owner ID is required and access cannot be granted from an invalid value', async () => {
  assert.throws(() => createAccessControl({ ownerId: undefined, filePath: join(tmpdir(), 'unused-access.json') }), /OWNER_TELEGRAM_ID/u);
  assert.throws(() => createAccessControl({ ownerId: '@username', filePath: join(tmpdir(), 'unused-access.json') }), /OWNER_TELEGRAM_ID/u);
});

test('AI quota repairs an array-shaped persisted counter and survives restart', async (t) => {
  const config = await fixture(t, { ownerId: 9001, aiDailyLimit: 1 });
  await writeFile(config.filePath, JSON.stringify({ version: 1, users: [], invites: {}, requests: {}, aiCalls: [] }));
  const first = createAccessControl(config);
  assert.equal(await first.consumeAiCall(), true);
  const restarted = createAccessControl(config);
  assert.equal(await restarted.consumeAiCall(), false);
});
