import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { registerBotHandlers } from '../bot-handlers.js';
import { createAccessControl } from '../access-control.js';
import { escapeHtml, splitText } from '../telegram-format.js';

function setup({ complete, execute, memory, access: accessOverride, photoFails = false } = {}) {
  const bot = new Bot('0:test', { botInfo: { id: 0, is_bot: true, username: 'FoodMoodTestBot' } });
  const calls = [];
  let updateId = 0;
  const user = (id) => ({ id, is_bot: false, first_name: 'Test' });
  bot.api.config.use(async (_previous, method, payload) => {
    const result = { ...payload, message_id: calls.length + 100 };
    calls.push({ method, payload, result });
    if (method === 'sendPhoto' && photoFails) {
      return { ok: false, error_code: 400, description: 'Photo unavailable' };
    }
    return { ok: true, result };
  });
  registerBotHandlers(bot, {
    llm: { chat: { completions: { create: complete ?? (async () => ({ choices: [{ message: { content: '<b>Ответ</b>' } }] })) } } },
    model: 'test',
    kitchen: { listTools: async () => [], execute: execute ?? (async () => assert.fail('Unexpected MCP call')) },
    memory: { execute: memory ?? (async () => ({ status: 'ok', preferences: [] })) },
    access: accessOverride ?? {
      isOwner: (id) => id === 1,
      isAuthorized: async () => true,
      redeemInvite: async () => false,
      consumeRequest: async () => ({ allowed: true, remaining: 30 }),
      consumeAiCall: async () => true,
      createInvite: async () => ({ token: 'A'.repeat(43), expiresAt: Date.now() + 604800000 }),
      listUsers: async () => [],
      revoke: async () => false,
    },
  });
  const chat = (id) => ({ id, type: id > 0 ? 'private' : 'supergroup' });
  const send = (text, id = 1, chatId = id, thread) => bot.handleUpdate({
    update_id: ++updateId,
    message: { from: user(id), chat: chat(chatId), message_id: updateId, date: 1, text,
      is_topic_message: Boolean(thread), message_thread_id: thread,
      entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(/\s/u)[0].length }] : [] },
  });
  const click = (data, messageId, id = 1, chatId = id, thread) => bot.handleUpdate({
    update_id: ++updateId,
    callback_query: { id: String(updateId), from: user(id), data, chat_instance: 'test',
      message: { chat: chat(chatId), message_id: messageId, date: 1,
        is_topic_message: Boolean(thread), message_thread_id: thread } },
  });
  const last = (method = 'sendMessage') => calls.findLast((call) => call.method === method);
  return { send, click, calls, last };
}

test('Telegram HTML remains escaped and long messages split at word boundaries', async () => {
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
  assert.deepEqual(splitText('длинное слово далее', 12), ['длинное', 'слово далее']);
  assert.deepEqual(splitText('аааа😀аа', 5), ['аааа', '😀аа']);
  const content = ('<кот> & рыба 🐟 ').repeat(800).trim();
  const { send, calls } = setup({ complete: async () => ({ choices: [{ message: { content } }] }) });
  await send('Текст');
  const replies = calls.filter(({ method }) => method === 'sendMessage');
  assert.ok(replies.length > 1);
  const decoded = replies.map(({ payload }) => {
    assert.equal(payload.parse_mode, 'HTML');
    assert.equal(payload.link_preview_options.is_disabled, true);
    assert.ok(!payload.text.includes('<кот>'));
    const text = payload.text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    assert.ok(text.length <= 4096);
    return text;
  });
  assert.equal(decoded.join(' '), content);
});

test('a simple local recipe request skips the model and returns the usual recipe card', async () => {
  const { send, last } = setup({ complete: async () => assert.fail('Simple local recipe called the model') });
  await send('Цезарь с креветками');
  assert.match(last().payload.text, /Цезарь с креветками/u);
  assert.match(last().payload.text, /кулинарная коллекция FOOD MOOD/u);
  assert.match(last().payload.text, /Креветки очищенные/u);
});

test('Печеночный торт сразу открывается полноценной локальной карточкой', async () => {
  const { send, last } = setup({ complete: async () => assert.fail('Liver cake should be found locally') });
  await send('Печеночный торт');
  const card = last().payload.text;
  assert.match(card, /Печёночный торт/u);
  assert.match(card, /Время приготовления: 90 мин/u);
  assert.match(card, /Порций: 2/u);
  assert.match(card, /Печень куриная/u);
  assert.match(card, /Промазывай каждый блин/u);
  assert.match(card, /кулинарная коллекция FOOD MOOD/u);
  assert.doesNotMatch(card, /TheMealDB|API|recipeId|local-\d+/iu);
});

test('Терамиссу хочу распознаётся и выдаётся карточкой тирамису', async () => {
  const { send, last } = setup({ complete: async () => assert.fail('Tiramisu typo should resolve locally') });
  await send('Терамиссу хочу');
  const card = last().payload.text;
  assert.match(card, /Тирамису классический/u);
  assert.match(card, /Маскарпоне/u);
  assert.match(card, /Время приготовления: 270 мин/u);
  assert.match(card, /охлади не менее 4 часов/u);
});

test('Что на ужин съесть выдаёт разнообразные карточки с мягким учётом предпочтений', async () => {
  const { send, last } = setup({
    complete: async () => assert.fail('A simple dinner recommendation should not call the model'),
    memory: async () => ({ status: 'ok', preferences: ['Люблю пасту'] }),
  });
  await send('Что на ужин съесть');
  const first = last().payload.text;
  await send('Что на ужин съесть');
  const second = last().payload.text;
  assert.match(first, /Время приготовления:/u);
  assert.match(first, /Ингредиенты/u);
  assert.match(second, /Порций:/u);
  assert.notEqual(first, second);
  assert.doesNotMatch(first + second, /TheMealDB|API|recipeId|local-\d+/iu);
});

test('closed club blocks every route, invite is redeemed once, owner controls members, and user quota applies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'food-mood-club-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const access = createAccessControl({ ownerId: 10, filePath: join(directory, 'access.json'), userDailyLimit: 1 });
  let modelCalls = 0;
  const { send, click, last } = setup({
    access,
    complete: async () => { modelCalls++; return { choices: [{ message: { content: 'Ответ' } }] }; },
  });

  await send('Пицца', 99);
  assert.match(last().payload.text, /^Привет, я food mood ♡[\s\S]*закрытого клуба по приглашениям/u);
  await send('/users', 99);
  assert.match(last().payload.text, /закрытого клуба/u);
  await click('fm:unknown:shopping', 101, 99);
  assert.match(last('answerCallbackQuery').payload.text, /приглашениям/u);
  assert.equal(modelCalls, 0);

  await send('/invite', 10);
  const token = last().payload.text.match(/start=invite_([\w-]{32,100})/u)?.[1];
  assert.ok(token);
  await send(`/start invite_${token}`, 20);
  assert.match(last().payload.text, /^Привет, я food mood ♡/u);
  assert.equal(await access.isAuthorized(20), true);
  await send(`/start invite_${token}`, 21);
  assert.match(last().payload.text, /закрытого клуба/u);
  await send('Пицца Маргарита', 20);
  assert.match(last().payload.text, /Пицца Маргарита/u);
  await send('Пицца Маргарита', 20);
  assert.match(last().payload.text, /загляни завтра/iu);
  await send('/users', 10);
  assert.match(last().payload.text, /20/u);
  await send('/revoke 20', 10);
  assert.match(last().payload.text, /отозван/u);
  assert.equal(await access.isAuthorized(20), false);
});

test('a card survives photo delivery failure and its buttons expire after an hour', async (t) => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ meals: [{
    idMeal: '101', strMeal: 'Rice', strMealThumb: 'https://www.themealdb.com/images/media/meals/rice.jpg',
  }] }));
  const { send, click, last } = setup({
    photoFails: true,
    complete: async ({ messages }) => ({ choices: [{ message: messages.at(-1).role === 'tool'
      ? { content: '{"recipeId":"101","title":"Рис","steps":["Выдуманный шаг"]}' }
      : { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function',
        function: { name: 'search_recipes', arguments: '{"query":"rice"}' } }] } }] }),
  });
  await send('Рис');
  const card = last();
  assert.ok(last('sendPhoto'));
  assert.match(card.payload.text, /нет списка ингредиентов[\s\S]*нет шагов приготовления/u);
  assert.doesNotMatch(card.payload.text, /Выдуманный шаг/u);
  const portions = card.payload.reply_markup.inline_keyboard[0][0].callback_data;
  await click(portions, card.result.message_id);
  assert.match(last().payload.text, /Пришли ингредиенты с количествами/u);
  time += 60 * 60 * 1000;
  await click(portions, card.result.message_id);
  assert.match(last('answerCallbackQuery').payload.text, /недоступна/u);
});

test('main keyboard routes free text, preferences, manual nutrition and shopping', async () => {
  const preferences = [];
  const { send, last } = setup({
    memory: async (id) => {
      preferences.push(id);
      return { status: 'ok', preferences: ['<люблю кофе>'] };
    },
    execute: async ({ function: tool }) => {
      assert.equal(tool.name, 'calculate_nutrition');
      assert.deepEqual(JSON.parse(tool.arguments), { weightG: 200, per100g: { energyKcal: 80, fatG: 0 } });
      return { status: 'ok', data: { nutrition: { energyKcal: 160, fatG: 0 } } };
    },
  });
  await send('/start');
  assert.match(last().payload.text, /^Привет, я food mood ♡[\s\S]*Твой личный кулинарный друг\.[\s\S]*С любовью, loppunop\.$/u);
  assert.deepEqual(last().payload.reply_markup.keyboard.flat().map(({ text }) => text), [
    '🍝 Хочу рецепт', '🥑 Что есть дома?', '🤍 Удиви меня', '🛒 Список покупок',
    '🍰 Хочу сладкое', '📖 Меню на неделю', '🔥 Калории и БЖУ', '🧠 Мои предпочтения', '🔄 Новый диалог',
  ]);
  await send('/help');
  assert.match(last().payload.text, /Выбери кнопку ниже/u);
  assert.equal(last().payload.reply_markup.keyboard.flat().length, 9);
  await send('🧠 Мои предпочтения', 2);
  assert.match(last().payload.text, /&lt;люблю кофе&gt;/u);
  await send('🧠 Мои предпочтения', 1, -1);
  assert.match(last().payload.text, /личном чате/u);
  assert.deepEqual(preferences, [2]);
  await send('🔥 Калории и БЖУ');
  await send('200; 80; -; 0; -');
  assert.match(last().payload.text, /ккал — 160/u);
  await send('🛒 Список покупок');
  assert.match(last().payload.text, /пока пуст/u);
  await send('🔄 Новый диалог');
  assert.match(last().payload.text, /очищена/u);
  await send('Обычный вопрос');
  assert.equal(last().payload.text, '&lt;b&gt;Ответ&lt;/b&gt;');
});

test('new recipe, pantry, surprise, shopping, dessert, and weekly menu buttons all respond', async () => {
  const generated = JSON.stringify({ title: 'Домашний десерт', prepTimeMinutes: 25, servings: 2,
    ingredients: [{ name: 'Творог', amount: '300 г' }, { name: 'Яйцо', amount: '1 шт.' }, { name: 'Мука', amount: '40 г' }],
    steps: ['Смешай творог с яйцом.', 'Добавь муку и перемешай.', 'Запеки до золотистой корочки.'] });
  const { send, last } = setup({ complete: async ({ messages }) => ({ choices: [{ message: {
    content: messages.at(-1).content.includes('меню на неделю') ? 'Пн — паста; Вт — суп; Ср — овощное рагу.' : generated,
  } }] }) });
  await send('🍝 Хочу рецепт');
  await send('Запеканка');
  assert.match(last().payload.text, /Запеканка|Домашний десерт/u);
  await send('🔄 Новый диалог');
  await send('🥑 Что есть дома?');
  await send('творог, яйцо, мука');
  assert.match(last().payload.text, /Ингредиенты/u);
  await send('🤍 Удиви меня');
  assert.match(last().payload.text, /Ингредиенты/u);
  await send('🛒 Список покупок');
  assert.match(last().payload.text, /Список покупок/u);
  await send('🍰 Хочу сладкое');
  assert.match(last().payload.text, /авторский вариант, составленный ИИ/u);
  await send('📖 Меню на неделю');
  assert.match(last().payload.text, /Пн — паста/u);
});

test('the control pantry list selects chocolate banana pancakes without an LLM search', async () => {
  let modelCalls = 0;
  const { send, last } = setup({ complete: async () => { modelCalls++; return { choices: [{ message: { content: '' } }] }; } });
  await send('🥑 Что есть дома?');
  await send('Молоко, банан, яйца, какао, мука');
  assert.match(last().payload.text, /Шоколадно-банановые панкейки[\s\S]*Молоко — 180 мл[\s\S]*Какао-порошок — 15 г/u);
  assert.match(last().payload.text, /Ингредиенты[\s\S]*Приготовление/u);
  assert.equal(modelCalls, 0);
});

test('a pantry miss generates a Russian recipe without searching external recipe APIs', async () => {
  const generated = JSON.stringify({ title: 'Тёплый салат из нута и тофу', prepTimeMinutes: 20, servings: 2,
    ingredients: [{ name: 'Нут', amount: '240 г' }, { name: 'Тофу', amount: '180 г' }, { name: 'Шпинат', amount: '60 г' }],
    steps: ['Обсуши нут и нарежь тофу.', 'Обжарь их до золотистого цвета.', 'Добавь шпинат и прогрей до мягкости.'] });
  let modelCalls = 0;
  const { send, last } = setup({ complete: async (args) => {
    modelCalls++;
    assert.ok(args.messages.at(-1).content.includes('Продукты пользователя: нут, тофу, шпинат'));
    assert.ok(args.tools.every(({ function: tool }) => !['search_recipes', 'find_by_ingredient'].includes(tool.name)));
    return { choices: [{ message: { content: generated } }] };
  } });
  await send('🥑 Что есть дома?');
  await send('нут, тофу, шпинат');
  assert.match(last().payload.text, /Тёплый салат из нута и тофу[\s\S]*Нут — 240 г[\s\S]*Шпинат — 60 г/u);
  assert.match(last().payload.text, /авторский вариант, составленный ИИ/u);
  assert.equal(modelCalls, 1);
});

test('recipe cards use source photos and scope callbacks and calculations to the card owner', async (t) => {
  const meal = (id) => ({ idMeal: id, strMeal: 'Chicken', strCategory: 'Chicken', strIngredient1: 'Rice', strMeasure1: '100 g',
    strIngredient2: 'Salt', strMeasure2: 'to taste', strInstructions: 'Wash rice. Cook rice.',
    strMealThumb: 'https://www.themealdb.com/images/media/meals/chicken.jpg',
    strSource: 'https://example.com/meal?x=1&y=2' });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.hostname === 'world.openfoodfacts.org') {
      assert.match(url.pathname, /001234\.json$/u);
      return Response.json({ product: { product_name: '<Продукт>', nutriments: { 'energy-kcal_100g': 100 } } });
    }
    if (url.pathname.endsWith('/filter.php')) {
      assert.equal(url.searchParams.get('c'), 'Chicken');
      return Response.json({ meals: [meal('101'), meal('102')] });
    }
    if (url.pathname.endsWith('/lookup.php')) {
      assert.equal(url.searchParams.get('i'), '102');
      return Response.json({ meals: [meal('102')] });
    }
    return Response.json({ meals: [meal('101'), meal('102')] });
  });
  const tools = [];
  const requests = [];
  const { send, click, last, calls } = setup({
    complete: async ({ messages }) => {
      requests.push(messages.map(({ content }) => content));
      const alternative = messages.some(({ content }) => content?.includes('ID, которые нужно исключить'));
      if (alternative && messages.at(-1).role === 'tool') {
        assert.deepEqual(JSON.parse(messages.at(-1).content).data.map(({ id }) => id), ['102']);
      }
      const message = messages.at(-1).role === 'tool' ? { content: JSON.stringify({
        recipeId: alternative ? '102' : '101', title: '<Курица>', ingredientNames: ['Рис', 'Соль'],
        steps: ['Промой рис', 'Свари рис'],
      }) } : { tool_calls: [{ id: 'tool', type: 'function',
        function: alternative ? { name: 'find_by_category', arguments: '{"category":"Chicken"}' }
          : { name: 'search_recipes', arguments: '{"query":"chicken"}' } }] };
      return { choices: [{ message: { role: 'assistant', ...message } }] };
    },
    execute: async ({ function: tool }) => {
      const args = JSON.parse(tool.arguments);
      tools.push({ name: tool.name, args });
      if (tool.name === 'calculate_nutrition') return { status: 'ok', data: { nutrition: { energyKcal: 250 } } };
      const ingredients = tool.name === 'create_shopping_list' ? args.recipes[0] :
        args.ingredients.map((item) => ({ ...item, amount: item.amount * args.targetServings / args.originalServings }));
      return { status: 'ok', data: { ingredients } };
    },
  });
  await send('🥑 Из моих продуктов', 1, -1, 10);
  await send('рис и курица', 1, -1, 10);
  assert.match(requests[0].at(-1), /из моих продуктов/iu);
  const card = last();
  const photo = last('sendPhoto');
  assert.match(photo.payload.photo, /^https:\/\/www\.themealdb\.com\//u);
  assert.equal(photo.payload.caption, undefined);
  assert.equal(photo.payload.message_thread_id, 10);
  assert.match(card.payload.text, /&lt;Курица&gt;[\s\S]*Рис — 100 г[\s\S]*1\. Промой рис[\s\S]*2\. Свари рис/u);
  assert.doesNotMatch(card.payload.text, /themealdb|\/meal\/101|recipeId|API/iu);
  assert.doesNotMatch(card.payload.text, /https:\/\/example\.com\/meal/u);
  assert.match(card.payload.text, /Порций: 2/u);
  const [portions, nutrition, shopping, another] = card.payload.reply_markup.inline_keyboard.flat()
    .map(({ callback_data: data }) => data);
  for (const data of [portions, nutrition, shopping, another]) assert.ok(Buffer.byteLength(data) <= 64);
  const ownClick = (data) => click(data, card.result.message_id, 1, -1, 10);
  await click(shopping, card.result.message_id, 2, -1, 10);
  await click(shopping, card.result.message_id, 1, -1, 11);
  await click(shopping, card.result.message_id + 1, 1, -1, 10);
  assert.equal(last(), card);
  assert.equal(tools.length, 0);
  await ownClick(portions);
  assert.match(last().payload.text, /исходное и желаемое/u);
  const prompt = last();
  await ownClick(portions);
  assert.equal(last(), prompt);
  await send('2 5', 1, -1, 10);
  assert.match(last().payload.text, /Рис — 250 г[\s\S]*Соль — По вкусу/u);
  assert.deepEqual(tools[0].args, {
    originalServings: 2, targetServings: 5, ingredients: [{ name: 'Рис', amount: 100, unit: 'г' }],
  });
  await ownClick(nutrition);
  assert.match(last().payload.text, /Приблизительная оценка по списку ингредиентов/u);
  assert.doesNotMatch(last().payload.text, /Укажи вес порции|USDA|FoodData|https?:\/\//iu);
  await send('250; 001234', 1, -1, 10);
  assert.match(last().payload.text, /&lt;Продукт&gt;[\s\S]*ккал — 250[\s\S]*Open Food Facts/u);
  await Promise.all([ownClick(shopping), ownClick(shopping)]);
  assert.equal(tools.filter(({ name }) => name === 'create_shopping_list').length, 1);
  await send('🛒 Список покупок', 1, -1, 10);
  assert.match(last().payload.text, /Рис — 250 г/u);
  await ownClick(another);
  assert.doesNotMatch(last().payload.text, /themealdb|\/meal\/102|recipeId|API/iu);
  const photos = calls.filter(({ method }) => method === 'sendPhoto').length;
  await ownClick(another);
  assert.equal(calls.filter(({ method }) => method === 'sendPhoto').length, photos);
  await send('/reset', 1, -1, 10);
  await ownClick(portions);
  assert.match(last('answerCallbackQuery').payload.text, /недоступна/u);
  await send('🍝 Хочу рецепт', 1, -1, 10);
  await send('запеканка', 1, -1, 10);
  assert.ok(requests.some((messages) => messages.includes('Найди подходящий рецепт по запросу: запеканка')));
});

test('English-only external recipe details are translated before displaying a card', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ meals: [{
    idMeal: '801', strMeal: 'Chicken stew', strIngredient1: 'Chicken breast', strMeasure1: '200 g',
    strIngredient2: 'Onion', strMeasure2: '1 piece', strInstructions: 'Cut the chicken. Cook it thoroughly with onion.',
  }] }));
  let callsToModel = 0;
  const { send, last } = setup({ complete: async (args) => {
    callsToModel++;
    if (args.tool_choice === 'none') return { choices: [{ message: { content: JSON.stringify({
      title: 'Куриное рагу', ingredientNames: ['Куриная грудка', 'Лук'],
      steps: ['Нарежь курицу.', 'Туши её с луком до полной готовности.'],
    }) } }] };
    const messages = args.messages;
    if (messages.at(-1).role === 'tool') return { choices: [{ message: { content: JSON.stringify({
      recipeId: '801', title: 'Chicken stew (рагу)', ingredientNames: ['Chicken breast — курица', 'Onion — лук'], steps: ['Cut the chicken. Нарежь курицу.', 'Cook it thoroughly with onion. Туши до готовности.'],
    }) } }] };
    return { choices: [{ message: { tool_calls: [{ id: 'tool', type: 'function',
      function: { name: 'search_recipes', arguments: '{"query":"chicken stew"}' } }] } }] };
  } });
  await send('🍝 Хочу рецепт');
  await send('Chicken stew');
  const card = last();
  assert.match(card.payload.text, /Куриное рагу[\s\S]*Куриная грудка[\s\S]*Нарежь курицу[\s\S]*Туши её/u);
  assert.doesNotMatch(card.payload.text, /Chicken|Onion|Cut the chicken|Cook it thoroughly|TheMealDB/iu);
  assert.equal(callsToModel, 3);
});

test('portion buttons, multiple targets, feast and shopping replacement use the latest recipe quantities', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ meals: [{
    idMeal: '201', strMeal: 'Rice', strIngredient1: 'Rice', strMeasure1: '200g',
    strIngredient2: 'Water', strMeasure2: 'As required',
  }] }));
  const targets = [];
  let modelCalls = 0;
  const { send, click, last } = setup({
    complete: async ({ messages }) => {
      modelCalls++;
      return { choices: [{ message: messages.at(-1).role === 'tool'
        ? { content: '{"recipeId":"201","title":"Рис"}' }
        : { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function',
          function: { name: 'search_recipes', arguments: '{"query":"rice"}' } }] } }] };
    },
    execute: async ({ function: tool }) => {
      const args = JSON.parse(tool.arguments);
      if (tool.name === 'create_shopping_list') return { status: 'ok', data: { ingredients: args.recipes.flat() } };
      assert.equal(tool.name, 'scale_ingredients');
      assert.equal(args.originalServings, 2);
      targets.push(args.targetServings);
      return { status: 'ok', data: { ingredients: args.ingredients.map((item) =>
        ({ ...item, amount: item.amount / args.originalServings * args.targetServings })) } };
    },
  });
  const button = (message, label, user = 1) => click(message.payload.reply_markup.inline_keyboard.flat()
    .find(({ text }) => text === label).callback_data, message.result.message_id, user, 1);
  await send('Рис');
  const card = last();
  assert.match(card.payload.text, /вода — По необходимости/u);
  await button(card, '🧮 Пересчитать порции');
  const sizes = last();
  assert.deepEqual(sizes.payload.reply_markup.inline_keyboard.flat().map(({ text }) => text),
    ['1', '2', '3', '4', '5', '6', '7', '8', '10', 'Указать своё количество', 'Застолье']);
  await button(sizes, '3');
  assert.match(last().payload.text, /Сколько порций в исходном/u);
  await send('2.5');
  assert.deepEqual(targets, []);
  await send('2');
  assert.match(last().payload.text, /рис — 300 г/u);
  await send('3');
  assert.match(last().payload.text, /рис — 300 г/u);
  await button(last(), 'Изменить количество порций');
  await send('3 и 7');
  assert.match(last().payload.text, /рис — 300 г[\s\S]*рис — 700 г/u);
  await button(card, '🛒 Список покупок');
  const variants = last();
  await button(variants, '7 порц.', 2);
  assert.equal(last(), variants);
  await button(variants, '7 порц.');
  assert.match(last().payload.text, /рис — 700 г/u);
  await send('🛒 Список покупок', 2, 1);
  assert.match(last().payload.text, /пока пуст/u);
  await button(sizes, 'Застолье');
  const feast = last();
  await button(feast, '20');
  assert.match(last().payload.text, /рис — 2\s000 г/u);
  await button(feast, '50');
  await send('🛒 Список покупок');
  assert.match(last().payload.text, /рис — 5\s000 г/u);
  await button(card, '🧮 Пересчитать порции');
  await button(last(), 'Застолье');
  await button(last(), 'Указать своё количество');
  await send('11');
  assert.match(last().payload.text, /рис — 1\s100 г/u);
  await send('25');
  assert.match(last().payload.text, /рис — 2\s500 г/u);
  assert.deepEqual(targets, [3, 3, 3, 7, 20, 50, 11, 25]);
  assert.equal(modelCalls, 2);
  await send('🛒 Список покупок');
  assert.match(last().payload.text, /рис — 2\s500 г/u);
  await button(last(), 'Очистить список');
  await send('🛒 Список покупок');
  assert.match(last().payload.text, /пока пуст/u);
});

test('recipe nutrition reports only covered values, using a supplied final weight and serving count', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.hostname === 'api.nal.usda.gov') {
      return Response.json({ foods: [{ description: 'Carrot, raw', fdcId: 123,
        foodNutrients: [{ nutrientId: 1008, value: 40 }, { nutrientId: 1004, value: 0 }] }] });
    }
    return Response.json({ meals: [{
      idMeal: '202', strMeal: 'Carrot', strIngredient1: 'Carrot', strMeasure1: '200 g',
      strIngredient2: 'Carrot', strMeasure2: '1 piece',
    }] });
  });
  const { send, click, last, calls } = setup({
    complete: async ({ messages }) => ({ choices: [{ message: messages.at(-1).role === 'tool'
      ? { content: '{"recipeId":"202","title":"Морковь"}' }
      : { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function',
        function: { name: 'search_recipes', arguments: '{"query":"carrot"}' } }] } }] }),
  });
  await send('Морковь');
  const card = last();
  await click(card.payload.reply_markup.inline_keyboard[0][1].callback_data, card.result.message_id);
  const initial = calls.find(({ payload }) => payload.text?.includes('Приблизительная оценка'));
  assert.match(initial.payload.text, /недостаточно данных[\s\S]*80[\s\S]*нужен вес/u);
  assert.doesNotMatch(initial.payload.text, /На 100 г готового блюда/u);
  await send('2=100; порции 3; вес 240');
  assert.match(last().payload.text, /На всё блюдо[\s\S]*ккал — 120[\s\S]*жиры, г — 0[\s\S]*На одну порцию[\s\S]*ккал — 40[\s\S]*На 100 г готового блюда[\s\S]*ккал — 50/u);
  assert.doesNotMatch(last().payload.text, /food-details|USDA|FoodData|https?:\/\//iu);
  assert.doesNotMatch(last().payload.text, /белки, г/u);
});

test('a missing catalog recipe gets a clearly labeled generated recipe card without an external ID', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ meals: null }));
  let turn = 0;
  const toolCall = (name, args) => ({ role: 'assistant', tool_calls: [{
    id: name, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] });
  const { send, last, calls } = setup({ complete: async () => {
    const responses = [
      toolCall('search_recipes', { query: 'borscht request' }),
      { content: 'No direct match.' },
      { content: JSON.stringify({ title: 'Домашний борщ', servings: 4, prepTimeMinutes: 80,
        ingredients: [{ name: 'Свёкла', amount: '300 г' }, { name: 'Капуста', amount: '200 г' }, { name: 'Картофель', amount: '250 г' }],
        steps: ['Нарежь овощи.', 'Свари картофель и капусту.', 'Добавь свёклу и доведи до готовности.'] }) },
    ];
    return { choices: [{ message: responses[turn++] }] };
  } });
  await send('Рецепт редкого блюда фообара, которого нет в базе');
  assert.match(last().payload.text, /Источник: авторский вариант, составленный ИИ/u);
  assert.match(last().payload.text, /Время приготовления: 80 мин/u);
  assert.match(last().payload.text, /Порций: 4/u);
  assert.match(last().payload.text, /Свёкла/u);
  assert.doesNotMatch(last().payload.text, /TheMealDB|API|recipeId|No direct match/iu);
});

test('a missing name search prompts the model to try a real TheMealDB filter with saved preferences', async (t) => {
  const meal = { idMeal: '301', strMeal: 'Pasta', strCategory: 'Pasta', strIngredient1: 'Tomato', strMeasure1: '250 g' };
  const endpoints = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    endpoints.push(url.pathname.split('/').at(-1));
    if (url.pathname.endsWith('/search.php')) return Response.json({ meals: null });
    if (url.pathname.endsWith('/filter.php')) assert.equal(url.searchParams.get('c'), 'Pasta');
    return Response.json({ meals: [meal] });
  });
  const toolCall = (name, args) => ({ role: 'assistant', tool_calls: [{
    id: name, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] });
  let turn = 0;
  const { send, last } = setup({
    memory: async (id) => {
      assert.equal(id, 4);
      return { status: 'ok', preferences: ['Люблю блюда с помидорами'] };
    },
    complete: async ({ messages }) => {
      assert.ok(messages.some(({ content }) => content?.includes('Люблю блюда с помидорами')));
      const responses = [
        toolCall('search_recipes', { query: 'tomato pasta with a special name' }),
        { content: 'Точного совпадения нет.' },
        toolCall('find_by_category', { category: 'Pasta' }),
        { content: '{"recipeId":"301","title":"Паста с помидорами","ingredientNames":["помидор"]}' },
      ];
      if (turn === 2) assert.match(messages.at(-1).content, /По названию результатов нет/u);
      return { choices: [{ message: responses[turn++] }] };
    },
  });
  await send('Найди пасту с помидорами', 4);
  assert.deepEqual(endpoints, ['search.php', 'filter.php', 'lookup.php']);
  assert.match(last().payload.text, /Паста с помидорами/u);
  assert.doesNotMatch(last().payload.text, /TheMealDB|themealdb|\/meal\/301|recipeId/iu);
});
