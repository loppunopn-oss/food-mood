import { measuredIngredients } from './recipe-ingredients.js';

const nutrientIds = { energyKcal: [1008, 2048, 2047], proteinsG: [1003], fatG: [1004], carbohydratesG: [1005] };
const normalized = (name) => name.toLowerCase().trim().replace(/\s+/gu, ' ');
const massFactors = { г: 1, кг: 1000, мг: 0.001, унция: 28.349523125, фунт: 453.59237 };
const wholeEgg = 'egg, whole, raw, fresh';
const eggYolk = 'egg, yolk, raw, fresh';
const dryPasta = ['pasta, dry, enriched, spaghetti', 'pasta, dry, enriched'];
const cookedPasta = ['pasta, cooked, enriched, without added salt'];
const uncookedBacon = ['pork, cured, bacon, unprepared'];
const romano = ['cheese, romano'];
const equivalentNames = {
  salt: ['salt, table'], 'table salt': ['salt, table'], sugar: ['sugars, granulated'],
  'olive oil': ['oil, olive, salad or cooking'], 'lemon juice': ['lemon juice, raw'],
  eggs: [wholeEgg], egg: [wholeEgg], 'egg yolk': [eggYolk], 'egg yolks': [eggYolk],
  garlic: ['garlic, raw'], potatoes: ['potatoes, flesh and skin, raw'],
  'black pepper': ['spices, pepper, black'],
  spaghetti: dryPasta, 'dry spaghetti': dryPasta, 'dried spaghetti': dryPasta,
  'cooked spaghetti': cookedPasta, 'boiled spaghetti': cookedPasta,
  bacon: uncookedBacon, 'raw bacon': uncookedBacon,
  'pan-fried bacon': ['pork, cured, bacon, pre-sliced, cooked, pan-fried'],
  pecorino: romano, 'pecorino romano': romano,
  молоко: ['milk, whole, 3.25% milkfat, without added vitamin a and vitamin d'],
  банан: ['bananas, raw'], бананы: ['bananas, raw'], 'банан спелый': ['bananas, raw'],
  яйцо: [wholeEgg], яйца: [wholeEgg],
  какао: ['cocoa, dry powder, unsweetened'], 'какао порошок': ['cocoa, dry powder, unsweetened'], 'какао-порошок': ['cocoa, dry powder, unsweetened'],
  мука: ['wheat flour, white, all-purpose, enriched, bleached'], 'мука пшеничная': ['wheat flour, white, all-purpose, enriched, bleached'],
  'масло растительное': ['oil, vegetable, soybean, refined'], 'масло оливковое': ['oil, olive, salad or cooking'],
  'сахар': ['sugars, granulated'], соль: ['salt, table'], вода: ['beverages, water, tap, drinking'],
};

const eggPortionSource = 'https://www.ars.usda.gov/ARSUserFiles/oc/np/NutritiveValueofFoods/NutritiveValueofFoods.pdf#page=28';
const pieceWeights = { egg: 50, eggs: 50, яйцо: 50, яйца: 50, 'egg yolk': 17, 'egg yolks': 17 };
const cache = new Map();
const day = 24 * 60 * 60 * 1000;

async function search(query, apiKey) {
  const url = new URL('https://api.nal.usda.gov/fdc/v1/foods/search');
  url.search = new URLSearchParams({
    api_key: apiKey, query, pageSize: '30',
    dataType: 'Foundation,SR Legacy',
  });
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('USDA FoodData Central unavailable');
  const { foods } = await response.json();
  if (!Array.isArray(foods)) throw new Error('Invalid USDA search response');
  return foods;
}

async function lookup(name, apiKey) {
  const aliases = Object.hasOwn(equivalentNames, name) ? equivalentNames[name] : [];
  const descriptions = aliases.length ? aliases : [name, `${name}, raw`];
  const queries = /\p{Script=Cyrillic}/u.test(name) && aliases.length
    ? aliases.map((alias) => alias.replaceAll(',', ''))
    : [name, ...aliases.map((alias) => alias.replaceAll(',', ''))];
  for (const query of new Set(queries)) {
    const foods = await search(query, apiKey);
    for (const candidate of descriptions) {
      const food = foods.find(({ description, fdcId }) =>
        Number.isSafeInteger(fdcId) && typeof description === 'string' && normalized(description) === candidate);
      if (!food) continue;
      const per100g = Object.fromEntries(Object.entries(nutrientIds).flatMap(([field, ids]) => {
        const value = ids.map((id) => food.foodNutrients?.find(({ nutrientId }) => nutrientId === id)?.value)
          .find((value) => Number.isFinite(value) && value >= 0);
        return value === undefined ? [] : [[field, value]];
      }));
      if (Object.keys(per100g).length) {
        return { per100g, source: `https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients` };
      }
    }
  }
}

function cachedLookup(name) {
  const apiKey = process.env.FDC_API_KEY?.trim() || 'DEMO_KEY';
  const key = JSON.stringify([apiKey, name]);
  const cached = cache.get(key);
  if (cached?.expires > Date.now()) return cached.result;
  const entry = { expires: Infinity };
  entry.result = lookup(name, apiKey).then((food) => {
    entry.expires = Date.now() + (food ? day : 60 * 60 * 1000);
    return food;
  }).catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
    return null;
  });
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return entry.result;
}

export async function estimateRecipe(ingredients, weights = new Map()) {
  const results = await Promise.all(ingredients.map(async (ingredient, index) => {
    const query = normalized(ingredient.sourceName ?? '');
    const [item] = measuredIngredients([{ ...ingredient, name: query || ingredient.name }]).measured;
    const referenceWeight = item?.unit === 'шт.' && Object.hasOwn(pieceWeights, query) &&
      !/\b(?:small|medium|extra[ -]?large|jumbo)\b/iu.test(ingredient.amount) ? pieceWeights[query] : undefined;
    const volumeGramFactors = { молоко: 1.03, 'масло растительное': 0.92, 'масло оливковое': 0.92, вода: 1, 'лимонный сок': 1.03 };
    const volumeFactor = item?.unit === 'мл' ? volumeGramFactors[query] : undefined;
    const approximate = !weights.has(index + 1) && (referenceWeight || volumeFactor);
    const grams = weights.get(index + 1) ?? (item && item.amount * (referenceWeight ?? volumeFactor ?? massFactors[item.unit]));
    if (!Number.isFinite(grams) || grams <= 0) {
      return { missing: `${index + 1}. ${ingredient.name} — нужен вес в граммах` };
    }
    if (!query) return { missing: `${ingredient.name} — нужны данные о составе` };
    const food = await cachedLookup(query);
    if (!food) return { missing: `${ingredient.name} — ${food === null ? 'база временно недоступна' : 'в базе нет точного совпадения'}` };
    const notes = [];
    if (referenceWeight) notes.push(`${index + 1}. ${ingredient.name} — примерно ${grams} г (по ${referenceWeight} г на яйцо).`);
    if (volumeFactor) notes.push(`${index + 1}. ${ingredient.name} — примерно ${grams} г по справочной плотности продукта.`);
    if (equivalentNames[query] === romano) notes.push(`${ingredient.name} — оценка по справочной записи для сыра романо.`);
    if (equivalentNames[query]?.[0]?.includes('soybean')) notes.push(`${index + 1}. ${ingredient.name} — оценка по справочной записи для соевого растительного масла.`);
    return { ...food, grams, notes, weightSource: approximate ? eggPortionSource : undefined,
      missing: Object.keys(food.per100g).length < Object.keys(nutrientIds).length
        ? `${ingredient.name} — в справочной записи есть не все показатели` : undefined };
  }));
  const totals = {};
  const partial = {};
  for (const field of Object.keys(nutrientIds)) {
    const known = results.filter((item) => Object.hasOwn(item.per100g ?? {}, field));
    if (!known.length) continue;
    const sum = known.reduce((total, item) => total + item.per100g[field] * item.grams / 100, 0);
    if (Number.isFinite(sum)) (known.length === results.length ? totals : partial)[field] = sum;
  }
  return {
    totals, partial, missing: results.filter((item) => item.missing).map((item) => item.missing),
    notes: results.flatMap((item) => item.notes ?? []),
    sources: [...new Set(results.flatMap((item) => [item.source, item.weightSource]).filter(Boolean))],
  };
}
