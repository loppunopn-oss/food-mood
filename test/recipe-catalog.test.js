import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findPantryRecipe, recipeCatalog, searchLocalRecipes } from '../recipe-catalog.js';

test('local catalog contains 100+ complete recipes across all required categories', () => {
  assert.ok(recipeCatalog.length >= 100);
  assert.deepEqual(new Set(recipeCatalog.map(({ category }) => category)), new Set([
    'Домашняя русская кухня', 'Итальянская кухня', 'Салаты', 'Завтраки', 'Супы',
    'Горячие блюда и гарниры', 'Быстрые блюда', 'Десерты', 'ПП-рецепты',
  ]));
  for (const recipe of recipeCatalog) {
    assert.ok(recipe.name && recipe.servings > 0 && recipe.prepTimeMinutes > 0);
    assert.ok(recipe.ingredients.length >= 3);
    assert.ok(recipe.ingredients.every(({ amount }) => /^\d+(?:\.\d+)?\s/u.test(amount)));
    assert.ok(recipe.steps.length >= 3);
  }
});

test('local search finds required popular meals by exact and fuzzy Russian names', () => {
  const cases = [
    ['пицца', 'Пицца Маргарита'], ['пицца пеперони', 'Пицца Пепперони'],
    ['лазанья', 'Лазанья болоньезе'], ['домашние котлеты', 'Домашние котлеты'],
    ['котлеты с гречкой', 'Котлеты с гречкой'], ['гречка с курицей', 'Гречка с курицей'],
    ['цезарь с курицей', 'Цезарь с курицей'], ['цезарь с креветками', 'Цезарь с креветками'],
    ['сырники', 'Сырники классические'], ['блины', 'Блины на молоке'], ['борш', 'Борщ домашний'],
  ];
  for (const [query, expected] of cases) {
    assert.equal(searchLocalRecipes(query, { limit: 1 })[0]?.name, expected, query);
  }
});

test('local catalog resolves liver cake and a conversational misspelling of tiramisu', () => {
  assert.equal(searchLocalRecipes('Печеночный торт', { limit: 1 })[0]?.name, 'Печёночный торт');
  assert.equal(searchLocalRecipes('Терамиссу хочу', { limit: 1 })[0]?.name, 'Тирамису классический');
  const liverCake = searchLocalRecipes('Печеночный торт', { limit: 1 })[0];
  assert.ok(liverCake.ingredients.some(({ name }) => /печень/iu.test(name)));
  assert.equal(liverCake.steps.length, 3);
  const tiramisu = searchLocalRecipes('Терамиссу хочу', { limit: 1 })[0];
  assert.ok(tiramisu.ingredients.some(({ name }) => /маскарпоне/iu.test(name)));
  assert.ok(tiramisu.steps.some((step) => /охлади не менее 4 часов/iu.test(step)));
});

test('ingredient queries find local dishes by products on hand', () => {
  const result = searchLocalRecipes('что приготовить из курицы и риса', { limit: 1 })[0];
  assert.ok(result);
  assert.ok(result.ingredients.some(({ name }) => /курин/iu.test(name)));
  assert.ok(result.ingredients.some(({ name }) => /рис/iu.test(name)));
});

test('pantry matching uses all listed products and rejects recipes with missing core ingredients', () => {
  const prompt = 'Подбери подходящий рецепт только из доступных продуктов. Продукты пользователя: Молоко, банан, яйца, какао, мука';
  const recipe = findPantryRecipe(prompt);
  assert.equal(recipe.name, 'Шоколадно-банановые панкейки');
  for (const product of ['Молоко', 'Банан', 'Яйца', 'Какао', 'Мука']) {
    assert.ok(recipe.ingredients.some(({ name }) => name.toLocaleLowerCase('ru').includes(product.toLocaleLowerCase('ru'))), product);
  }
  assert.equal(findPantryRecipe('Продукты пользователя: курица, рис, шафран'), undefined);
});

test('priority recipes have matching signature ingredients and cooking steps', () => {
  const first = (name) => searchLocalRecipes(name, { limit: 1 })[0];
  assert.ok(first('Пицца Пепперони').ingredients.some(({ name }) => /пепперони/iu.test(name)));
  assert.ok(first('Пицца четыре сыра').ingredients.filter(({ name }) => /сыр|моцарелла|горгонзола|пармезан|рикотта/iu.test(name)).length >= 4);
  const lasagna = first('Лазанья болоньезе');
  assert.ok(lasagna.ingredients.some(({ name }) => /листы лазаньи/iu.test(name)));
  assert.ok(lasagna.steps.some((step) => /слоями/iu.test(step)));
  assert.ok(first('Домашние котлеты').ingredients.some(({ name }) => /фарш/iu.test(name)));
  assert.ok(first('Котлеты с гречкой').ingredients.some(({ name }) => /греч/iu.test(name)));
  assert.ok(first('Гречка с курицей').ingredients.some(({ name }) => /курин/iu.test(name)));
  assert.ok(first('Цезарь с курицей').ingredients.some(({ name }) => /курин/iu.test(name)));
  assert.ok(first('Цезарь с креветками').ingredients.some(({ name }) => /кревет/iu.test(name)));
});
