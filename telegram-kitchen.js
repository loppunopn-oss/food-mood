import { randomBytes } from 'node:crypto';
import { InlineKeyboard, Keyboard } from 'grammy';
import { executeFoodTool } from './food-tools.js';
import { replyText } from './telegram-format.js';
import { measuredIngredients } from './recipe-ingredients.js';
import { estimateRecipe } from './recipe-nutrition.js';

const menu = {
  recipe: '🍝 Хочу рецепт',
  pantry: '🥑 Что есть дома?',
  surprise: '🤍 Удиви меня',
  shopping: '🛒 Список покупок',
  sweet: '🍰 Хочу сладкое',
  week: '📖 Меню на неделю',
  nutrition: '🔥 Калории и БЖУ',
  preferences: '🧠 Мои предпочтения',
  reset: '🔄 Новый диалог',
};
const keyboard = new Keyboard()
  .text(menu.recipe).text(menu.pantry).row()
  .text(menu.surprise).text(menu.shopping).row()
  .text(menu.sweet).text(menu.week).row()
  .text(menu.nutrition).text(menu.preferences).row()
  .text(menu.reset).resized();
const actions = { portions: '🧮 Пересчитать порции', nutrition: '🔥 Рассчитать БЖУ',
  shopping: menu.shopping, another: '🍽 Другой рецепт' };
const nutritionFields = {
  energyKcal: 'ккал', proteinsG: 'белки, г', fatG: 'жиры, г', carbohydratesG: 'углеводы, г',
};
const nutritionPrompt = 'Укажи вес порции в граммах и показатели на 100 г через точку с запятой. ' +
  'Например: 250; 180; 10; 6; 22 (вес; ккал; белки; жиры; углеводы). ' +
  'Вместо неизвестного показателя поставь «-». Для продукта с этикеткой можно отправить вес и штрихкод: 250; 3017620422003.';
const portionsPrompt = 'Укажи одно или несколько целых чисел от 1 до 100, например «3 и 7».';
const formatNumber = new Intl.NumberFormat('ru', { maximumSignificantDigits: 8 });
const displayAmount = ({ name, amount, unit }) => `• ${name} — ${formatNumber.format(amount)}${unit === '×' ? '' : ` ${unit}`}`;
const displayOriginal = ({ name, amount }) => `• ${name} — ${amount ?? 'количество не указано'}`;
const call = (name, args = {}) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } });
const number = (input = '') => /^\d+(?:[.,]\d+)?$/u.test(input) ? Number(input.replace(',', '.')) : NaN;
const positive = (value) => Number.isFinite(value) && value > 0;
const serving = (value) => Number.isInteger(value) && value >= 1 && value <= 100;
const parseServings = (text) => (/^\d+(?:(?:\s*[,;]\s*|\s+и\s+|\s+)\d+)*$/iu.test(text)
  ? text.match(/\d+/gu).map(Number) : []);
const displayIngredient = (ingredient, index) => {
  const { measured, other } = measuredIngredients([ingredient]);
  return `${index + 1}. ${(measured.length ? displayAmount(measured[0]) : displayOriginal(other[0])).slice(2)}`;
};
const nutritionOptions = 'Для расчёта на порцию укажи исходное число порций, для расчёта на 100 г — итоговый вес блюда по исходному рецепту. Например: «порции 4; вес 950». Если у ингредиента нет массы, укажи его номер из карточки и вес, например «2=150; 3=80». Все веса — в граммах.';

function recipeSteps(recipe) {
  if (recipe.steps?.length) return recipe.steps;
  const paragraphs = recipe.instructions?.split(/[\r\n]+/u)
    .map((step) => step.trim().replace(/^(?:step\s*\d+[.:)]?|\d+[.)])(?:\s+|$)/iu, '').trim())
    .filter(Boolean) ?? [];
  return paragraphs.length === 1 ? paragraphs[0].split(/(?<=[.!?])\s+(?=\p{Lu})/u) : paragraphs;
}

export function createTelegramKitchen({ memory, kitchen, clearHistory, askCook }) {
  const sessions = new Map();
  const cards = new Map();
  const scope = (ctx) => JSON.stringify([ctx.chat.id,
    (ctx.message ?? ctx.callbackQuery?.message)?.message_thread_id ?? null, ctx.from.id]);

  function session(key) {
    const state = sessions.get(key) ?? { shopping: new Map(), portions: new Map(), shown: new Set() };
    sessions.delete(key);
    sessions.set(key, state);
    if (sessions.size > 1000) sessions.delete(sessions.keys().next().value);
    return state;
  }

  function welcome(ctx, text) {
    return replyText(ctx, text, { replyMarkup: keyboard });
  }

  function reset(ctx) {
    if (ctx.from && !ctx.senderChat) {
      const key = scope(ctx);
      clearHistory(key);
      sessions.delete(key);
      for (const [id, card] of cards) if (card.key === key) cards.delete(id);
    }
    return welcome(ctx, '🧹 История текущего диалога очищена. Что приготовим?');
  }

  async function showRecipe(ctx, recipe, prompt) {
    const key = scope(ctx);
    const token = randomBytes(12).toString('hex');
    const markup = new InlineKeyboard()
      .text(actions.portions, `fm:${token}:portions`).text(actions.nutrition, `fm:${token}:nutrition`).row()
      .text(actions.shopping, `fm:${token}:shopping`).text(actions.another, `fm:${token}:another`);
    const title = recipe.name || 'Рецепт TheMealDB';
    const photo = recipe.photo && new URL(recipe.photo);
    if (photo?.protocol === 'https:' && ['themealdb.com', 'www.themealdb.com'].includes(photo.hostname)) {
      try {
        await ctx.replyWithPhoto(photo.href);
      } catch {
        // Карточка остаётся доступной, если Telegram не смог скачать фото.
      }
    }
    const steps = recipeSteps(recipe);
    const details = [
      `⏱️ Время приготовления: ${recipe.prepTimeMinutes ?? 40} мин`,
      `🍽 Порций: ${recipe.servings ?? 2}`,
      '',
      '🧺 Ингредиенты', ...recipe.ingredients.map(displayIngredient),
      ...(recipe.ingredients.length ? [] : ['В источнике нет списка ингредиентов.']),
      '', '👩‍🍳 Приготовление', ...steps.map((step, index) => `${index + 1}. ${step}`),
      ...(steps.length ? [] : ['В источнике нет шагов приготовления.']),
      '', recipe.local ? 'Источник: кулинарная коллекция FOOD MOOD.' : recipe.generated ? 'Источник: авторский вариант, составленный ИИ.' : 'Источник: кулинарная коллекция FOOD MOOD.',
    ];
    const message = await replyText(ctx, details.join('\n'), { heading: `🍽 ${title.slice(0, 256).replace(/[\uD800-\uDBFF]$/u, '')}`, replyMarkup: markup });
    cards.set(token, { key, recipe, prompt, token, messageId: message?.message_id, controls: new Map(),
      expires: Date.now() + 60 * 60 * 1000 });
    const state = session(key);
    state.shown.add(recipe.id);
    if (state.shown.size > 1000) state.shown.delete(state.shown.values().next().value);
    if (cards.size > 1000) cards.delete(cards.keys().next().value);
  }

  async function showShopping(ctx, state, entries, heading) {
    if (!entries.size) {
      await replyText(ctx, 'Список пока пуст. Открой рецепт и нажми под ним «🛒 Список покупок».');
      return true;
    }
    const measured = [];
    const other = new Map();
    for (const { items } of entries.values()) {
      if (items.measured.length) measured.push(items.measured);
      for (const item of items.other) {
        other.set(JSON.stringify([item.name.toLowerCase(), item.amount]), item);
      }
    }
    const result = measured.length ? await kitchen.execute(call('create_shopping_list', { recipes: measured })) : undefined;
    if (result && result.status !== 'ok') {
      await replyText(ctx, 'Не удалось собрать список покупок. Попробуй чуть позже.');
      return false;
    }
    const lines = result?.data.ingredients.map(displayAmount) ?? [];
    if (other.size) lines.push('', 'Количество нужно уточнить:', ...[...other.values()].map(displayOriginal));
    const token = randomBytes(12).toString('hex');
    const replyMarkup = new InlineKeyboard().text('Очистить список', `fm:${token}:clear`);
    const message = await replyText(ctx, lines.join('\n').trim() || 'В рецептах пока нет ингредиентов.', { heading, replyMarkup });
    state.clearButton = { token, messageId: message?.message_id };
    return true;
  }

  async function calculateNutrition(ctx, text, recipe) {
    const [rawWeight, ...values] = text.split(';').map((part) => part.trim());
    const weightG = number(rawWeight);
    const barcode = values.length === 1 && /^\d{4,24}$/u.test(values[0]) ? values[0] : undefined;
    if (!positive(weightG) || (!barcode && (values.length !== 4 ||
        values.some((value) => value !== '-' && !Number.isFinite(number(value)))))) {
      await replyText(ctx, nutritionPrompt);
      return false;
    }
    let per100g;
    let name = recipe?.name;
    if (barcode) {
      const product = await executeFoodTool(call('get_product_info', { barcode }));
      if (product.status !== 'ok') {
        await replyText(ctx, 'Не удалось получить данные по штрихкоду. Проверь его или пришли значения с этикетки.');
        return false;
      }
      name = product.data.name ?? `Продукт ${barcode}`;
      per100g = Object.fromEntries(Object.keys(nutritionFields)
        .map((field) => [field, product.data.nutritionPer100g[field]])
        .filter(([, value]) => Number.isFinite(value) && value >= 0));
    } else {
      per100g = Object.fromEntries(Object.keys(nutritionFields)
        .map((field, index) => [field, number(values[index])])
        .filter(([, value]) => Number.isFinite(value)));
    }
    if (!Object.keys(per100g).length) {
      await replyText(ctx, 'Понадобится хотя бы один показатель на 100 г.');
      return false;
    }
    const result = await kitchen.execute(call('calculate_nutrition', { weightG, per100g }));
    if (result.status !== 'ok') {
      await replyText(ctx, 'Не удалось рассчитать БЖУ. Проверь числа или попробуй чуть позже.');
      return false;
    }
    const lines = Object.entries(result.data.nutrition)
      .map(([field, value]) => `• ${nutritionFields[field]} — ${formatNumber.format(value)}`);
    if (lines.length < 4) lines.push('', 'Остальные показатели неизвестны.');
    if (barcode) lines.push('', `Источник: Open Food Facts — https://world.openfoodfacts.org/product/${barcode}`);
    await replyText(ctx, lines.join('\n'), {
      heading: `🔥 На ${formatNumber.format(weightG)} г${name ? ` · ${[...name].slice(0, 160).join('')}` : ''}`,
    });
    return true;
  }

  async function cardMenu(ctx, card, text, rows) {
    const markup = new InlineKeyboard();
    for (const row of rows) {
      for (const [label, action] of row) markup.text(label, `fm:${card.token}:${action}`);
      markup.row();
    }
    const message = await replyText(ctx, text, { replyMarkup: markup });
    card.controls.set(message?.message_id, new Set(rows.flat().map(([, action]) => action)));
    if (card.controls.size > 5) card.controls.delete(card.controls.keys().next().value);
  }

  async function scale(ctx, state, card, originalServings, targets) {
    if (!serving(originalServings) || !targets.length || !targets.every(serving)) {
      await replyText(ctx, !serving(originalServings) ? 'Сколько порций в исходном рецепте? Укажи целое число от 1 до 100.' : portionsPrompt);
      return false;
    }
    const { measured, other } = measuredIngredients(card.recipe.ingredients);
    const variants = new Map();
    for (const targetServings of new Set(targets)) {
      const result = await kitchen.execute(call('scale_ingredients', {
        originalServings, targetServings, ingredients: measured,
      }));
      if (result.status !== 'ok') {
        await replyText(ctx, 'Не удалось пересчитать порции. Проверь числа или попробуй чуть позже.');
        return false;
      }
      variants.set(targetServings, { measured: result.data.ingredients, other });
    }
    const revision = randomBytes(4).toString('hex');
    state.portions.set(card.recipe.id, { originalServings, variants, revision });
    if (state.portions.size > 1000) state.portions.delete(state.portions.keys().next().value);
    const lines = [...variants].flatMap(([target, items]) =>
      [`На ${target} порц.`, ...items.measured.map(displayAmount), '']);
    if (other.length) lines.push('Количество нужно уточнить:', ...other.map(displayOriginal));
    if (state.shopping.has(card.recipe.id)) {
      if (variants.size === 1) {
        const [target, items] = variants.entries().next().value;
        state.shopping.set(card.recipe.id, { items, revision, target });
      } else {
        lines.push('', 'В списке покупок пока прежнее количество. Выбери новый вариант кнопкой под рецептом.');
      }
    }
    state.pending = { action: 'portions', card, original: originalServings, followup: true };
    const replyMarkup = new InlineKeyboard().text('Изменить количество порций', `fm:${card.token}:portions`);
    const message = await replyText(ctx, lines.join('\n').trim(), {
      heading: `🧮 Порции: ${originalServings} → ${[...variants.keys()].join(', ')}`, replyMarkup,
    });
    card.portionResultId = message?.message_id;
    return true;
  }

  async function addShopping(ctx, state, card, target) {
    const portions = state.portions.get(card.recipe.id);
    const variants = portions?.variants;
    if (!target && variants?.size > 1) {
      const buttons = [...variants.keys()].map((count) => [`${count} порц.`, `buy-${portions.revision}-${count}`]);
      const rows = [];
      for (let index = 0; index < buttons.length; index += 5) rows.push(buttons.slice(index, index + 5));
      return cardMenu(ctx, card, 'На сколько порций добавить продукты?', rows);
    }
    target ??= variants?.keys().next().value;
    const existing = state.shopping.get(card.recipe.id);
    if (existing && existing.revision === portions?.revision && existing.target === target) return;
    if (!existing && state.shopping.size >= 30) return replyText(ctx, 'В списке уже 30 рецептов. Открой список покупок, чтобы очистить его.');
    const items = variants?.get(target) ?? measuredIngredients(card.recipe.ingredients);
    const updated = new Map(state.shopping).set(card.recipe.id, { items, revision: portions?.revision, target });
    if (await showShopping(ctx, state, updated, '🛒 Список покупок обновлён')) state.shopping = updated;
  }

  async function recipeNutrition(ctx, card, originalServings, weight, weights = new Map()) {
    const { totals, partial, missing, notes } = await estimateRecipe(card.recipe.ingredients, weights);
    const describe = (values, factor = 1) => Object.entries(values)
      .map(([field, value]) => `• ${nutritionFields[field]} — ${formatNumber.format(value * factor)}`);
    const lines = ['Приблизительная оценка по списку ингредиентов карточки.'];
    if (Object.keys(totals).length) {
      lines.push('', 'На всё блюдо по исходному рецепту', ...describe(totals));
      if (originalServings) lines.push('', 'На одну порцию', ...describe(totals, 1 / originalServings));
      if (weight) lines.push('', 'На 100 г готового блюда', ...describe(totals, 100 / weight));
    } else lines.push('Для оценки всего блюда пока недостаточно данных.');
    if (Object.keys(partial).length) lines.push('', 'Только по ингредиентам с данными для каждого показателя', ...describe(partial));
    if (missing.length) lines.push('', 'Что нужно уточнить', ...missing);
    if (notes.length) lines.push('', 'Справочные допущения', ...notes);
    if (notes.length || Object.keys(totals).length || Object.keys(partial).length) {
      lines.splice(1, 0, 'Значения примерные и зависят от продукта и способа приготовления.');
    }
    return replyText(ctx, lines.join('\n'));
  }

  async function handleText(ctx, text) {
    const state = session(scope(ctx));
    const action = Object.keys(menu).find((key) => menu[key] === text);
    if (action) state.pending = undefined;
    switch (action) {
      case 'reset': return reset(ctx);
      case 'recipe':
      case 'pantry':
        state.pending = { action };
        return replyText(ctx, action === 'recipe'
          ? 'Какое блюдо ищем? Напиши название или опиши, чего хочется.'
          : 'Перечисли продукты, которые есть дома. Можно добавить время и ограничения.');
      case 'surprise': return askCook(ctx, 'Что на ужин съесть? Удиви меня новым, вкусным и несложным вариантом.');
      case 'sweet': return askCook(ctx, 'Хочу сладкое. Подбери и оформи карточкой хороший рецепт десерта.');
      case 'week': return askCook(ctx, 'Составь разнообразное меню на неделю: семь разных ужинов, с коротким списком покупок. Учитывай мои предпочтения и ограничения.');
      case 'nutrition':
        state.pending = { action: 'nutrition' };
        return replyText(ctx, nutritionPrompt);
      case 'shopping': return showShopping(ctx, state, state.shopping, '🛒 Твой список покупок');
      case 'preferences': {
        if (ctx.chat.type !== 'private') return replyText(ctx, 'Предпочтения доступны в личном чате со мной.');
        const result = await memory.execute(ctx.from.id, call('read_preferences'));
        const preferences = result.preferences ?? [];
        return replyText(ctx, result.status !== 'ok' ? 'Память временно недоступна. Попробуй чуть позже.' :
          preferences.length ? preferences.map((item) => `• ${item}`).join('\n') :
            'Пока здесь пусто. Например, напиши «Запомни, что я люблю рамен».', { heading: '🧠 Мои предпочтения' });
      }
    }
    if (/^(отмена|отменить)$/iu.test(text) && state.pending) {
      state.pending = undefined;
      return replyText(ctx, 'Отменено. Чем помочь?');
    }
    if (state.pending?.followup && !/^\d[\d\s,;.и]*$/iu.test(text)) state.pending = undefined;
    const pending = state.pending;
    if (['nutrition', 'portions', 'recipeNutrition'].includes(pending?.action)) {
      if (pending.card && pending.card.expires <= Date.now()) {
        state.pending = undefined;
        return replyText(ctx, 'Эта карточка устарела. Найди рецепт заново.');
      }
      let done;
      if (pending.action === 'nutrition' || (pending.action === 'recipeNutrition' && /^\d+(?:[.,]\d+)?\s*;/u.test(text))) {
        done = await calculateNutrition(ctx, text, pending.card?.recipe);
      } else if (pending.action === 'portions') {
        const values = parseServings(text);
        const original = pending.original ?? values.shift();
        const targets = pending.target ? [pending.target] : values;
        if (pending.target && values.length) return replyText(ctx, 'Укажи только исходное число порций.');
        if (serving(original) && !targets.length) {
          pending.original = original;
          return replyText(ctx, portionsPrompt);
        }
        done = await scale(ctx, state, pending.card, original, targets);
      } else {
        const options = new Map((pending.options ?? new Map()));
        for (const part of text.split(';')) {
          const match = part.trim().match(/^(порции|вес|\d+)(?:\s*=\s*|\s+)(\d+(?:[.,]\d+)?)$/iu);
          if (!match) return replyText(ctx, nutritionOptions);
          const key = match[1].toLowerCase();
          const value = number(match[2]);
          if (!positive(value) || (key === 'порции' && !serving(value)) ||
              (/^\d+$/u.test(key) && (Number(key) < 1 || Number(key) > pending.card.recipe.ingredients.length))) {
            return replyText(ctx, nutritionOptions);
          }
          options.set(/^\d+$/u.test(key) ? Number(key) : key, value);
        }
        pending.options = options;
        await recipeNutrition(ctx, pending.card, options.get('порции') ?? state.portions.get(pending.card.recipe.id)?.originalServings,
          options.get('вес'), options);
        return;
      }
      if (done && pending.action !== 'portions') state.pending = undefined;
      return;
    }
    state.pending = undefined;
    const prompt = pending?.action === 'recipe' ? `Найди подходящий рецепт по запросу: ${text}` :
      pending?.action === 'pantry' ? `Подбери подходящий рецепт только из доступных продуктов. Не используй отсутствующие основные ингредиенты. Продукты пользователя: ${text}` : text;
    return askCook(ctx, prompt);
  }

  async function handleCallback(ctx) {
    const [, token, action] = ctx.callbackQuery.data.split(':');
    if (!ctx.chat || !ctx.from) return ctx.answerCallbackQuery();
    const key = scope(ctx);
    const messageId = ctx.callbackQuery.message?.message_id;
    if (action === 'clear') {
      const state = sessions.get(key);
      if (state?.clearButton?.token !== token || state.clearButton.messageId !== messageId) {
        return ctx.answerCallbackQuery({ text: 'Открой свой актуальный список покупок.' });
      }
      await ctx.answerCallbackQuery();
      state.shopping.clear();
      state.clearButton = undefined;
      return replyText(ctx, 'Список покупок очищен.');
    }
    const card = cards.get(token);
    const isRecipeAction = card?.messageId === messageId && Object.hasOwn(actions, action);
    const isPortionResultAction = card?.portionResultId === messageId && action === 'portions';
    if (!card || card.expires <= Date.now() || card.key !== key ||
        (!isRecipeAction && !isPortionResultAction && !card.controls.get(messageId)?.has(action))) {
      return ctx.answerCallbackQuery({ text: 'Эта кнопка недоступна. Открой свою свежую карточку рецепта.' });
    }
    const state = session(card.key);
    if ((state.pending?.card === card && state.pending.action === action && !state.pending.followup) ||
        (action === 'another' && card.alternativeShown)) {
      return ctx.answerCallbackQuery({ text: 'Это действие уже выбрано.' });
    }
    await ctx.answerCallbackQuery();
    const portions = state.portions.get(card.recipe.id);
    const original = portions?.originalServings;
    if (action.startsWith('buy-')) {
      const [, revision, count] = action.split('-');
      if (revision !== portions?.revision) return replyText(ctx, 'Расчёт обновился. Открой список покупок под рецептом снова.');
      return addShopping(ctx, state, card, Number(count));
    }
    if (action.startsWith('p-')) {
      const target = number(action.slice(2));
      if (serving(target) && original) {
        return scale(ctx, state, card, original, [target]);
      }
      state.pending = { action: 'portions', card, original, target: serving(target) ? target : undefined };
      return replyText(ctx, !original && serving(target) ? 'Сколько порций в исходном рецепте? Укажи целое число от 1 до 100.'
        : original ? portionsPrompt : `Укажи исходное и желаемое число порций, например «2; 3 и 7». ${portionsPrompt}`);
    }
    switch (action) {
      case 'portions':
        if (!measuredIngredients(card.recipe.ingredients).measured.length) {
          return replyText(ctx, 'В карточке нет точных количеств. Пришли ингредиенты с количествами и исходное и желаемое число порций обычным сообщением, и я помогу пересчитать.');
        }
        state.pending = { action, card, original };
        return cardMenu(ctx, card, original ? portionsPrompt :
          'Выбери желаемое число порций. TheMealDB не указал исходное. Можно сразу прислать исходное и желаемое число порций, например «2; 3 и 7».',
        [[1, 2, 3, 4, 5], [6, 7, 8, 10]].map((row) => row.map((count) => [String(count), `p-${count}`]))
          .concat([[['Указать своё количество', 'p-custom'], ['Застолье', 'feast']]]));
      case 'feast':
        return cardMenu(ctx, card, 'Застолье. Выбери число гостей или укажи своё до 100 порций.',
          [[12, 20, 30, 50, 100].map((count) => [String(count), `p-${count}`]),
            [['Указать своё количество', 'p-custom']]]);
      case 'nutrition':
        state.pending = { action: 'recipeNutrition', card };
        return recipeNutrition(ctx, card, original);
      case 'shopping': return addShopping(ctx, state, card);
      case 'another': {
        const excluded = [...state.shown];
        state.pending = undefined;
        card.alternativeShown = await askCook(ctx, card.prompt, excluded, card.recipe);
      }
    }
  }
  return { scope, welcome, reset, showRecipe, handleText, handleCallback };
}
