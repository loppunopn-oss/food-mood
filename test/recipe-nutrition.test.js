import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateRecipe } from '../recipe-nutrition.js';

const food = (description, fdcId) => ({
  description, fdcId,
  foodNutrients: [1008, 1003, 1004, 1005].map((nutrientId) => ({ nutrientId, value: 100 })),
});

test('carbonara uses dry pasta, uncooked bacon, Romano and an approximate yolk weight', async (t) => {
  const replies = new Map([
    ['spaghetti', [food('Pasta, cooked, enriched, without added salt', 1)]],
    ['pasta dry enriched spaghetti', [food('Pasta, dry, enriched, spaghetti', 2758998)]],
    ['bacon', [food('Bacon, turkey, unprepared', 2)]],
    ['pork cured bacon unprepared', [food('Pork, cured, bacon, unprepared', 168277)]],
    ['pecorino', []],
    ['cheese romano', [food('Cheese, romano', 171249)]],
    ['egg yolks', []],
    ['egg yolk raw fresh', [food('Egg, yolk, raw, fresh', 172184)]],
    ['cooked spaghetti', [food('Pasta, cooked, enriched, without added salt', 1)]],
  ]);
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    const query = url.searchParams.get('query');
    assert.ok(replies.has(query), query);
    return Response.json({ foods: replies.get(query) });
  });
  const ingredients = [
    { sourceName: 'Spaghetti', name: 'Спагетти', amount: '320g' },
    { sourceName: 'Egg Yolks', name: 'Желтки', amount: '6' },
    { sourceName: 'Bacon', name: 'Бекон', amount: '150g' },
    { sourceName: 'Pecorino', name: 'Пекорино', amount: '50g' },
    { sourceName: 'Salt', name: 'Соль', amount: 'As required' },
    { sourceName: 'Black Pepper', name: 'Перец', amount: 'As required' },
  ];
  const [first, repeated] = await Promise.all([estimateRecipe(ingredients), estimateRecipe(ingredients)]);
  assert.deepEqual(first, repeated);
  assert.equal(fetch.mock.callCount(), 8);
  assert.deepEqual(first.totals, {});
  assert.equal(first.partial.energyKcal, 622);
  assert.equal(first.missing.length, 2);
  assert.match(first.notes.join(' '), /примерно 102 г.*по 17 г.*сыра романо/u);
  for (const id of [2758998, 168277, 171249, 172184]) {
    assert.ok(first.sources.some((source) => source.includes(`/${id}/nutrients`)));
  }
  const adjusted = await estimateRecipe(ingredients.slice(0, 4), new Map([[2, 80]]));
  assert.equal(fetch.mock.callCount(), 8);
  assert.deepEqual(adjusted.totals, { energyKcal: 600, proteinsG: 600, fatG: 600, carbohydratesG: 600 });
  assert.doesNotMatch(adjusted.notes.join(' '), /примерно 102 г/u);
  const cooked = await estimateRecipe([{ ...ingredients[0], sourceName: 'Cooked Spaghetti' }]);
  assert.deepEqual(cooked.sources, ['https://fdc.nal.usda.gov/food-details/1/nutrients']);
});

test('USDA misses expire and temporary errors can be retried immediately', async (t) => {
  let time = Date.now();
  let requests = 0;
  t.mock.method(Date, 'now', () => time);
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (++requests === 1) return new Response(null, { status: 429 });
    return Response.json({ foods: [] });
  });
  const ingredients = [{ sourceName: 'Unknown ingredient', name: 'Ингредиент', amount: '100g' }];
  assert.match((await estimateRecipe(ingredients)).missing[0], /временно недоступна/u);
  assert.match((await estimateRecipe(ingredients)).missing[0], /нет точного совпадения/u);
  await estimateRecipe(ingredients);
  assert.equal(fetch.mock.callCount(), 2);
  time += 60 * 60 * 1000;
  await estimateRecipe(ingredients);
  assert.equal(fetch.mock.callCount(), 3);
});

test('Russian pancake ingredients are matched to reference foods and millilitres are estimated', async (t) => {
  const records = new Map([
    ['milk whole 3.25% milkfat without added vitamin a and vitamin d', 'Milk, whole, 3.25% milkfat, without added vitamin A and vitamin D'],
    ['bananas raw', 'Bananas, raw'],
    ['egg whole raw fresh', 'Egg, whole, raw, fresh'],
    ['cocoa dry powder unsweetened', 'Cocoa, dry powder, unsweetened'],
    ['wheat flour white all-purpose enriched bleached', 'Wheat flour, white, all-purpose, enriched, bleached'],
  ]);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const query = url.searchParams.get('query');
    const description = records.get(query);
    return Response.json({ foods: description ? [food(description, query.length + 500)] : [] });
  });
  const result = await estimateRecipe([
    { sourceName: 'Молоко', name: 'Молоко', amount: '180 мл' },
    { sourceName: 'Банан', name: 'Банан', amount: '120 г' },
    { sourceName: 'Яйца', name: 'Яйца', amount: '1 шт.' },
    { sourceName: 'Какао-порошок', name: 'Какао-порошок', amount: '15 г' },
    { sourceName: 'Мука пшеничная', name: 'Мука пшеничная', amount: '140 г' },
  ]);
  assert.equal(result.totals.energyKcal, 510.4);
  assert.equal(result.missing.length, 0);
  assert.match(result.notes.join(' '), /примерно 185\.4 г.*по справочной плотности/u);
  assert.match(result.notes.join(' '), /примерно 50 г.*по 50 г на яйцо/u);
});
