import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const dayKey = (now) => new Date(now).toISOString().slice(0, 10);
const digest = (token) => createHash('sha256').update(token).digest('hex');

export function createAccessControl({
  ownerId = process.env.OWNER_TELEGRAM_ID,
  filePath = process.env.ACCESS_STORE_PATH || '/var/lib/food-mood/access.json',
  userDailyLimit = Number(process.env.USER_DAILY_REQUEST_LIMIT || 30),
  aiDailyLimit = Number(process.env.AI_DAILY_CALL_LIMIT || 1000),
  now = Date.now,
} = {}) {
  const parsedOwnerId = Number(ownerId);
  if (!/^\d+$/.test(String(ownerId ?? '')) || !Number.isSafeInteger(parsedOwnerId) || parsedOwnerId <= 0) {
    throw new Error('OWNER_TELEGRAM_ID must be a positive numeric Telegram user ID');
  }
  for (const [label, limit] of [['USER_DAILY_REQUEST_LIMIT', userDailyLimit], ['AI_DAILY_CALL_LIMIT', aiDailyLimit]]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`${label} must be a positive integer`);
  }

  const storePath = resolve(filePath);
  let state;
  let tail = Promise.resolve();
  let writeIndex = 0;

  async function load() {
    if (state) return state;
    try {
      const parsed = JSON.parse(await readFile(storePath, 'utf8'));
      const objectMap = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      state = {
        version: 1,
        users: Array.isArray(parsed.users) ? [...new Set(parsed.users.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== parsedOwnerId))] : [],
        invites: objectMap(parsed.invites),
        requests: objectMap(parsed.requests),
        aiCalls: objectMap(parsed.aiCalls),
      };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Access store is unreadable or invalid JSON');
      state = { version: 1, users: [], invites: {}, requests: {}, aiCalls: {} };
    }
    return state;
  }

  async function persist() {
    await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
    const temporary = `${storePath}.${process.pid}.${++writeIndex}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, storePath);
  }

  function serialized(action) {
    const operation = tail.then(async () => {
      await load();
      return action();
    });
    tail = operation.catch(() => {});
    return operation;
  }

  return {
    ownerId: parsedOwnerId,
    userDailyLimit,
    aiDailyLimit,
    isOwner(userId) { return Number(userId) === parsedOwnerId; },
    async isAuthorized(userId) {
      if (Number(userId) === parsedOwnerId) return true;
      return serialized(async () => state.users.includes(Number(userId)));
    },
    async createInvite() {
      return serialized(async () => {
        const token = randomBytes(32).toString('base64url');
        const createdAt = now();
        for (const [key, invite] of Object.entries(state.invites)) {
          if (!Number.isFinite(invite?.expiresAt) || invite.expiresAt <= createdAt) delete state.invites[key];
        }
        state.invites[digest(token)] = { expiresAt: createdAt + 7 * 24 * 60 * 60 * 1000 };
        await persist();
        return { token, expiresAt: createdAt + 7 * 24 * 60 * 60 * 1000 };
      });
    },
    async redeemInvite(token, userId) {
      if (!/^[\w-]{32,100}$/.test(token ?? '') || !Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) return false;
      return serialized(async () => {
        const key = digest(token);
        const invite = state.invites[key];
        if (!invite || invite.expiresAt <= now()) return false;
        delete state.invites[key];
        const id = Number(userId);
        if (id !== parsedOwnerId && !state.users.includes(id)) state.users.push(id);
        await persist();
        return true;
      });
    },
    async listUsers() {
      return serialized(async () => [...state.users]);
    },
    async revoke(userId) {
      const id = Number(userId);
      if (!Number.isSafeInteger(id) || id <= 0 || id === parsedOwnerId) return false;
      return serialized(async () => {
        const index = state.users.indexOf(id);
        if (index < 0) return false;
        state.users.splice(index, 1);
        await persist();
        return true;
      });
    },
    async consumeRequest(userId) {
      if (Number(userId) === parsedOwnerId) return { allowed: true, remaining: Infinity };
      return serialized(async () => {
        const date = dayKey(now());
        const cutoff = dayKey(now() - 7 * 24 * 60 * 60 * 1000);
        for (const oldDate of Object.keys(state.requests)) if (oldDate < cutoff) delete state.requests[oldDate];
        const daily = state.requests[date] ??= {};
        const id = String(userId);
        const count = daily[id] ?? 0;
        if (count >= userDailyLimit) return { allowed: false, remaining: 0 };
        daily[id] = count + 1;
        await persist();
        return { allowed: true, remaining: userDailyLimit - count - 1 };
      });
    },
    async consumeAiCall() {
      return serialized(async () => {
        const date = dayKey(now());
        const cutoff = dayKey(now() - 7 * 24 * 60 * 60 * 1000);
        for (const oldDate of Object.keys(state.aiCalls)) if (oldDate < cutoff) delete state.aiCalls[oldDate];
        const count = state.aiCalls[date] ?? 0;
        if (count >= aiDailyLimit) return false;
        state.aiCalls[date] = count + 1;
        await persist();
        return true;
      });
    },
  };
}
