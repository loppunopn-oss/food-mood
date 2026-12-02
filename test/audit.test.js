import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { registerBotHandlers } from '../bot-handlers.js';
import { executeFoodTool } from '../food-tools.js';
import { createKitchenMcp } from '../kitchen-mcp.js';
import { createPreferenceMemory } from '../memory.js';

const call = (name, args, id = name) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});

function testBot(complete, memory = { execute: async () => ({ status: 'ok' }) }) {
  const bot = new Bot('0:test', { botInfo: { id: 0, is_bot: true, username: 'FoodMoodTestBot' } });
  const replies = [];
  bot.api.config.use(async (_previous, method, payload) => {
    if (method === 'sendMessage') replies.push(payload.text);
    return { ok: true, result: true };
  });
  registerBotHandlers(bot, {
    llm: { chat: { completions: { create: complete } } },
    model: 'test',
    kitchen: { listTools: async () => [] },
    memory,
    access: {
      isOwner: (id) => id === 1,
      isAuthorized: async () => true,
      redeemInvite: async () => false,
      consumeRequest: async () => ({ allowed: true, remaining: 30 }),
      consumeAiCall: async () => true,
      createInvite: async () => ({ token: 'A'.repeat(43) }),
      listUsers: async () => [],
      revoke: async () => false,
    },
  });
  let updateId = 0;
  const send = (text, userId = 1, chatId = userId, threadId) => bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: chatId > 0 ? 'private' : 'supergroup' },
      from: { id: userId, is_bot: false, first_name: 'Test' },
      message_thread_id: threadId,
      text,
      entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(/\s/u)[0].length }] : [],
    },
  });
  return { send, replies };
}

const completion = (message) => ({ choices: [{ message: { role: 'assistant', ...message } }] });

test('Telegram commands, reset, and history isolation across users, chats and topics', async () => {
  const requests = [];
  const { send, replies } = testBot(async ({ messages }) => {
    requests.push(messages.map(({ content }) => content));
    return completion({ content: 'Test answer' });
  });
  await send('/start');
  await send('/help');
  assert.match(replies[0], /food mood/i);
  assert.match(replies[1], /\/reset/);
  assert.equal(requests.length, 0);
  await send('previous');
  await send('next');
  assert.ok(requests.at(-1).includes('previous'));
  await send('/reset');
  await send('fresh');
  assert.ok(!requests.at(-1).includes('previous'));
  assert.match(replies[4], /очищена/u);
  await send('group secret', 1, -1, 10);
  for (const [user, chat, thread] of [[2, -1, 10], [1, -2, 10], [1, -1, 11]]) {
    await send('isolated', user, chat, thread);
    assert.ok(!requests.at(-1).includes('group secret'));
  }
});

test('tool calling returns results in order and limits requests to the model', async () => {
  const requests = [];
  const privateMemory = { execute: async () => assert.fail('Group must not access memory') };
  const { send, replies } = testBot(async (request) => {
    requests.push({ ...request, messages: [...request.messages] });
    if (request.tool_choice === 'none') return completion({ content: 'Final answer' });
    return completion({ tool_calls: [
      call('read_preferences', {}, 'memory'),
      call('get_product_info', { barcode: 'invalid' }, 'food'),
    ] });
  }, privateMemory);
  await send('query', 1, -1);
  assert.equal(requests.length, 6);
  assert.equal(replies.at(-1), 'Final answer');
  assert.ok(requests.every(({ tools }) => !tools.some(({ function: tool }) => tool.name === 'read_preferences')));
  const messages = requests[1].messages.slice(-3);
  assert.equal(messages[0].role, 'assistant');
  assert.deepEqual(messages.slice(1).map(({ role, tool_call_id, content }) =>
    [role, tool_call_id, JSON.parse(content).status]), [
    ['tool', 'memory', 'invalid_arguments'],
    ['tool', 'food', 'invalid_arguments'],
  ]);
});

test('empty responses and model failures receive a Telegram reply', async () => {
  const empty = testBot(async () => ({}));
  await empty.send('question');
  assert.match(empty.replies.at(-1), /не получилось|попробуем ещё/iu);
  for (const [status, code, expected] of [
    [401, undefined, /авторизоваться/u],
    [403, undefined, /авторизоваться/u],
    [429, undefined, /лимит/u],
    [404, undefined, /модель.*недоступна/iu],
    [503, undefined, /модель.*недоступна/iu],
    [400, 'model_not_found', /модель.*недоступна/iu],
    [500, undefined, /Не удалось/u],
  ]) {
    const failed = testBot(async () => { throw Object.assign(new Error('secret'), { status, code }); });
    await failed.send('question');
    assert.match(failed.replies.at(-1), expected);
    assert.ok(!failed.replies.at(-1).includes('secret'));
  }
  const duplicate = call('get_product_info', { barcode: '0012' });
  const malformed = testBot(async () => completion({ tool_calls: [duplicate, duplicate] }));
  await malformed.send('question');
  assert.match(malformed.replies.at(-1), /Не удалось/u);
});

test('recipe search expands Russian dish names to English aliases concurrently', async (t) => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(url.searchParams.get('s'));
    return Response.json({ meals: url.searchParams.get('s') === 'borscht' ? [{
      idMeal: '777', strMeal: 'Borscht', strIngredient1: 'Beetroot', strMeasure1: '2',
    }] : null });
  });
  const result = await executeFoodTool({ type: 'function', function: {
    name: 'search_recipes', arguments: JSON.stringify({ query: 'борщ' }),
  } });
  assert.equal(result.status, 'ok');
  assert.equal(result.data[0].id, '777');
  assert.ok(requested.includes('борщ'));
  assert.ok(requested.includes('borscht'));
});

test('the model-facing local recipe tool returns a complete local recipe card without HTTP', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Local recipe lookup made an HTTP request'));
  const result = await executeFoodTool({ type: 'function', function: {
    name: 'search_local_recipes', arguments: JSON.stringify({ query: 'Цезарь с креветками' }),
  } });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(result.status, 'ok');
  assert.equal(result.data[0].local, true);
  assert.equal(result.data[0].name, 'Цезарь с креветками');
  assert.ok(result.data[0].ingredients.some(({ name }) => /Креветки/iu.test(name)));
  assert.ok(result.data[0].steps.length >= 3);
});

test('food API adapters handle partial recipes, missing products and timeouts', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.signal);
    if (url.pathname.endsWith('/filter.php')) {
      assert.equal(url.searchParams.get('i'), 'chicken_breast');
      return Response.json({ meals: [{ idMeal: '1' }, { idMeal: '2' }] });
    }
    if (url.pathname.endsWith('/lookup.php')) {
      return url.searchParams.get('i') === '1'
        ? Response.json({ meals: [{ idMeal: '1', strMeal: 'Chicken' }] })
        : new Response(null, { status: 503 });
    }
    if (url.pathname.endsWith('/0012.json')) {
      assert.match(options.headers['User-Agent'], /FOOD-MOOD/);
      const fields = url.searchParams.get('fields').split(',');
      assert.ok(fields.includes('nutriments.proteins_100g'));
      assert.ok(!fields.includes('nutriments'));
      return Response.json({ product: { nutriments: { proteins_100g: 0 } } });
    }
    if (url.pathname.endsWith('/9999.json')) return new Response(null, { status: 404 });
    throw new DOMException('timeout', 'TimeoutError');
  });
  assert.deepEqual((await executeFoodTool(call('find_by_ingredient', { ingredient: 'Chicken Breast' })))
    .data.map(({ id }) => id), ['1']);
  const { data } = await executeFoodTool(call('get_product_info', { barcode: '0012' }));
  assert.equal(data.nutritionPer100g.proteinsG, 0);
  assert.equal(data.allergens, undefined);
  assert.equal((await executeFoodTool(call('get_product_info', { barcode: '9999' }))).status, 'not_found');
  assert.match((await executeFoodTool(call('search_recipes', { query: 'Pasta' }))).message, /вовремя/u);
  assert.equal(fetch.mock.callCount(), 6);
});

test('Open Food Facts retries a transient connection error once and respects HTTP throttling', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const warn = t.mock.method(console, 'warn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (fetch.mock.callCount() === 0) {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    }
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  });
  const result = await executeFoodTool(call('get_product_info', { barcode: '0012' }));
  assert.equal(result.status, 'unavailable');
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[20_000], [20_000]]);
  assert.deepEqual(warn.mock.calls.map(({ arguments: [, details] }) => [details.code, details.status, details.retry]), [
    ['ECONNRESET', undefined, true],
    [undefined, 429, false],
  ]);
});

test('kitchen MCP discovers and calls all tools, rejecting invalid inputs', async (t) => {
  const kitchen = createKitchenMcp();
  t.after(() => kitchen.close());
  assert.equal((await kitchen.listTools()).length, 3);
  const scale = (originalServings, targetServings = 5) => kitchen.execute(call('scale_ingredients', {
    originalServings, targetServings, ingredients: [{ name: 'Pasta', amount: 200, unit: 'g' }],
  }));
  assert.deepEqual((await scale(2)).data.ingredients, [{ name: 'Pasta', amount: 500, unit: 'g' }]);
  for (const target of [3, 7, 20, 50, 100]) {
    assert.deepEqual((await scale(2, target)).data.ingredients, [{ name: 'Pasta', amount: target * 100, unit: 'g' }]);
  }
  assert.equal((await scale(0)).status, 'invalid_arguments');
  const result = await kitchen.execute(call('calculate_nutrition', {
    weightG: 250, per100g: { energyKcal: 80, proteinsG: 0 },
  }));
  assert.deepEqual(result.data.nutrition, { energyKcal: 200, proteinsG: 0 });
  const shopping = await kitchen.execute(call('create_shopping_list', {
    recipes: [[{ name: 'Flour', unit: 'kg', amount: 1 }], [{ name: 'flour', unit: 'g', amount: 250 }]],
  }));
  assert.equal(shopping.data.ingredients[0].amount, 1250);
});

test('memory MCP persists across restart and restricts reads to the authenticated user', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'food-mood-'));
  const filePath = join(dir, 'memory.jsonl');
  let memory = createPreferenceMemory({ filePath });
  const read = call('read_preferences', {});
  try {
    assert.equal((await memory.execute(11, call('remember_preferences', { preferences: ['Ramen'] }))).status, 'ok');
    await memory.close();
    if (process.platform !== 'win32') assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    memory = createPreferenceMemory({ filePath });
    assert.deepEqual(await memory.execute(11, read), { status: 'ok', preferences: ['Ramen'] });
    assert.deepEqual(await memory.execute(12, read), { status: 'ok', preferences: [] });
    assert.equal((await memory.execute(12, call('read_preferences', { userId: 11 }))).status, 'invalid_arguments');
  } finally {
    await memory.close();
    await rm(dir, { recursive: false }).catch(async (error) => {
      if (error.code !== 'ERR_FS_EISDIR') throw error;
      const { readdir, rmdir, unlink } = await import('node:fs/promises');
      for (const name of await readdir(dir)) await unlink(join(dir, name));
      await rmdir(dir);
    });
  }
});

test('memory MCP uses MEMORY_FILE_PATH when no file path is passed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'food-mood-env-memory-'));
  const filePath = join(dir, 'memory.jsonl');
  const previousPath = process.env.MEMORY_FILE_PATH;
  process.env.MEMORY_FILE_PATH = filePath;
  const memory = createPreferenceMemory();
  try {
    assert.equal((await memory.execute(15, call('remember_preferences', { preferences: ['Ramen'] }))).status, 'ok');
    await memory.close();
    assert.equal((await stat(filePath)).isFile(), true);
  } finally {
    await memory.close();
    if (previousPath === undefined) delete process.env.MEMORY_FILE_PATH;
    else process.env.MEMORY_FILE_PATH = previousPath;
    await rm(dir, { recursive: false }).catch(async (error) => {
      if (error.code !== 'ERR_FS_EISDIR') throw error;
      const { readdir, rmdir, unlink } = await import('node:fs/promises');
      for (const name of await readdir(dir)) await unlink(join(dir, name));
      await rmdir(dir);
    });
  }
});
