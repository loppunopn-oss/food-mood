import { setTimeout as delay } from 'node:timers/promises';
import { searchLocalRecipes } from './recipe-catalog.js';

const mealDb = 'https://www.themealdb.com/api/json/v1/';
const productApi = 'https://world.openfoodfacts.org/api/v2/product/';
const productFields = [
  'product_name_ru', 'product_name', 'ingredients_text_ru', 'ingredients_text',
  'nutriments.energy-kcal_100g', 'nutriments.energy-kj_100g', 'nutriments.proteins_100g',
  'nutriments.fat_100g', 'nutriments.carbohydrates_100g', 'allergens', 'allergens_tags',
].join(',');
const temporaryProductErrors = new Set([
  'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const recipeSearchCache = new Map();
const nativeFetch = globalThis.fetch;
const recipeSearchTtlMs = 5 * 60_000;
const recipeAliases = new Map([
  ['борщ', ['borscht', 'borsch']], ['борщ украинский', ['ukrainian borscht', 'borscht']],
  ['сырники', ['syrniki', 'russian cheese pancakes']], ['блины', ['blini', 'russian pancakes']],
  ['пельмени', ['pelmeni', 'russian dumplings']], ['котлеты', ['russian meat patties', 'meatballs']],
  ['оливье', ['olivye', 'russian salad']], ['винегрет', ['vinaigrette salad']],
  ['плов', ['pilaf', 'plov']], ['шашлык', ['shashlik', 'kebab']],
  ['паста карбонара', ['spaghetti carbonara', 'carbonara']], ['карбонара', ['spaghetti carbonara', 'carbonara']],
  ['цезарь', ['caesar salad', 'caesar']], ['греческий салат', ['greek salad']],
  ['бефстроганов', ['beef stroganoff', 'stroganoff']], ['гуляш', ['goulash']],
  ['пицца', ['pizza']], ['паста', ['pasta']], ['ризотто', ['risotto']],
  ['чизкейк', ['cheesecake']], ['яблочный пирог', ['apple pie']],
  ['chicken soup', ['chicken soup']], ['chicken kiev', ['kyiv chicken', 'chicken kiev']],
  ['beef stroganoff', ['beef stroganoff', 'бефстроганов']], ['borscht', ['borscht', 'борщ']],
  ['syrniki', ['syrniki', 'сырники']], ['pelmeni', ['pelmeni', 'пельмени']],
]);

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function getMeals(endpoint, parameter, value) {
  const apiKey = process.env.THEMEALDB_API_KEY?.trim() || '1';
  const url = new URL(endpoint, new URL(`${encodeURIComponent(apiKey)}/`, mealDb));
  url.searchParams.set(parameter, value);
  const data = await fetchJson(url);
  if (data.meals === null || data.meals === 'no data found') return [];
  if (!Array.isArray(data.meals)) throw new Error('Некорректный ответ TheMealDB');
  return data.meals;
}

function presentText(value) {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function webLink(value) {
  const text = presentText(value);
  if (!text || !URL.canParse(text)) return undefined;
  const url = new URL(text);
  return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined;
}

function recipe(meal) {
  const ingredients = [];
  for (let index = 1; index <= 20; index++) {
    const name = presentText(meal[`strIngredient${index}`]);
    if (name) ingredients.push({ name, amount: presentText(meal[`strMeasure${index}`]) });
  }
  return {
    id: meal.idMeal,
    name: presentText(meal.strMeal),
    category: presentText(meal.strCategory),
    ingredients,
    instructions: presentText(meal.strInstructions),
    photo: webLink(meal.strMealThumb),
    source: webLink(meal.strSource),
  };
}

async function searchRecipes(query, excluded) {
  const normalized = query.toLocaleLowerCase('ru').replace(/[ё]/gu, 'е').trim();
  const aliases = recipeAliases.get(normalized) ?? [];
  const variants = [...new Set([query, ...aliases])].slice(0, 4);
  const results = await Promise.allSettled(variants.map(async (term) => {
    const key = term.toLocaleLowerCase('en').trim();
    const cacheEnabled = globalThis.fetch === nativeFetch;
    const cached = cacheEnabled ? recipeSearchCache.get(key) : undefined;
    if (cached && cached.expires > Date.now()) return cached.meals;
    const meals = await getMeals('search.php', 's', term);
    if (cacheEnabled) {
      recipeSearchCache.set(key, { meals, expires: Date.now() + recipeSearchTtlMs });
      if (recipeSearchCache.size > 200) recipeSearchCache.delete(recipeSearchCache.keys().next().value);
    }
    return meals;
  }));
  const meals = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  if (!meals.length) {
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  const unique = [...new Map(meals.map((meal) => [String(meal.idMeal), meal])).values()];
  return unique.filter((meal) => !excluded.includes(String(meal.idMeal))).slice(0, 5).map(recipe);
}

async function getRecipeDetails(id) {
  const [meal] = await getMeals('lookup.php', 'i', id);
  return meal ? recipe(meal) : null;
}

async function findByFilter(parameter, value, excluded) {
  const meals = await getMeals('filter.php', parameter, value);
  const candidates = meals.filter((meal) => !excluded.includes(String(meal.idMeal))).slice(0, 3);
  const details = await Promise.allSettled(candidates.map((meal) => getRecipeDetails(meal.idMeal)));
  const recipes = details.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
  const failure = details.find((result) => result.status === 'rejected');
  if (!recipes.length && failure) throw failure.reason;
  return recipes;
}

function nutrient(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

async function fetchProduct(barcode) {
  const url = new URL(`${barcode}.json`, productApi);
  url.searchParams.set('fields', productFields);
  const email = process.env.FOOD_MOOD_CONTACT_EMAIL?.trim();
  const contact = /^[\x21-\x7e]+@[\x21-\x7e]+$/u.test(email ?? '')
    ? email
    : 'https://github.com/loppunopn-oss/food-mood';
  const headers = { 'User-Agent': `FOOD-MOOD/1.0 (${contact})` };

  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    const signal = AbortSignal.timeout(20_000);
    let response;
    try {
      response = await fetch(url, { headers, signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('HTTP error');
      const data = await response.json();
      if (data?.status === 0) return null;
      if (!data?.product || typeof data.product !== 'object' || Array.isArray(data.product)) {
        throw new Error('Invalid product response');
      }
      return data.product;
    } catch (error) {
      const code = error.cause?.code;
      const timedOut = signal.aborted || error.name === 'TimeoutError';
      const httpError = response && !response.ok;
      // HTTP responses may reflect API rate limits, including 503 during global throttling.
      const retry = attempt === 1 && !httpError && (timedOut || temporaryProductErrors.has(code));
      console.warn('Open Food Facts request failed', {
        attempt,
        elapsedMs: Math.round(performance.now() - started),
        status: response?.status,
        reason: httpError ? 'http_error' : timedOut ? 'timeout' : response ? 'invalid_or_unreadable_body' : 'connection_error',
        code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/u.test(code) ? code : undefined,
        retry,
      });
      if (!retry) throw signal.reason ?? error;
      await delay(2_000 + Math.random() * 500);
    }
  }
}

async function getProductInfo(barcode) {
  const product = await fetchProduct(barcode);
  if (!product) return null;
  const nutrients = product.nutriments ?? {};
  return {
    barcode,
    name: presentText(product.product_name_ru) ?? presentText(product.product_name),
    ingredients: presentText(product.ingredients_text_ru) ?? presentText(product.ingredients_text),
    nutritionPer100g: {
      energyKcal: nutrient(nutrients['energy-kcal_100g']),
      energyKj: nutrient(nutrients['energy-kj_100g']),
      proteinsG: nutrient(nutrients.proteins_100g),
      fatG: nutrient(nutrients.fat_100g),
      carbohydratesG: nutrient(nutrients.carbohydrates_100g),
    },
    allergens: presentText(product.allergens) ??
      (Array.isArray(product.allergens_tags) && product.allergens_tags.length
        ? product.allergens_tags
        : undefined),
    source: `https://world.openfoodfacts.org/product/${barcode}`,
  };
}

const definitions = {
  search_local_recipes: {
    description: 'Сначала ищи рецепт во внутреннем проверенном локальном каталоге FOOD MOOD по названию, синонимам и опечаткам. Для рецептов из каталога верни точный ID.',
    parameter: 'query',
    schema: { type: 'string', minLength: 1, maxLength: 160 },
    run: (query, excluded) => searchLocalRecipes(query, { limit: 5 })
      .filter((item) => !excluded.includes(String(item.id)))
      .map(({ localMatchScore, localProductHits, localNameMatch, ...item }) => ({ ...item, local: true })),
  },
  search_recipes: {
    description: 'Поиск полных рецептов TheMealDB по названию блюда на английском. До пяти результатов.',
    parameter: 'query',
    schema: { type: 'string', minLength: 1, maxLength: 100 },
    run: searchRecipes,
  },
  find_by_ingredient: {
    description: 'Поиск полных рецептов TheMealDB по одному основному ингредиенту на английском. До трёх результатов.',
    parameter: 'ingredient',
    schema: { type: 'string', minLength: 1, maxLength: 100 },
    run: (ingredient, excluded) => findByFilter('i', ingredient.toLowerCase().replace(/\s+/g, '_'), excluded),
  },
  find_by_category: {
    description: 'Поиск альтернативных рецептов TheMealDB по категории на английском, например Seafood, Pasta, Dessert. До трёх результатов.',
    parameter: 'category',
    schema: { type: 'string', minLength: 1, maxLength: 100 },
    run: (category, excluded) => findByFilter('c', category, excluded),
  },
  get_recipe_details: {
    description: 'Полный рецепт TheMealDB по ID блюда из результатов поиска.',
    parameter: 'id',
    schema: { type: 'string', pattern: '^[0-9]{1,20}$' },
    run: getRecipeDetails,
  },
  get_product_info: {
    description: 'Карточка Open Food Facts по штрихкоду. Сохраняй начальные нули.',
    parameter: 'barcode',
    schema: { type: 'string', pattern: '^[0-9]{4,24}$' },
    run: getProductInfo,
  },
};

export const foodTools = Object.entries(definitions).map(([name, { description, parameter, schema }]) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties: { [parameter]: schema },
      required: [parameter],
      additionalProperties: false,
    },
  },
}));

export async function executeFoodTool(call, excluded = []) {
  const name = call.function?.name;
  if (call.type !== 'function' || !Object.hasOwn(definitions, name)) {
    return { status: 'invalid_arguments', message: 'Неизвестный инструмент.' };
  }
  console.log(`Вызов инструмента: ${name}`);
  const { parameter, schema, run } = definitions[name];
  let value;
  try {
    const args = JSON.parse(call.function.arguments);
    if (args && Object.keys(args).length === 1 && typeof args[parameter] === 'string') {
      value = args[parameter].trim();
    }
  } catch {
    // Некорректные аргументы возвращаются модели для исправления.
  }
  if (!value || value.length > (schema.maxLength ?? Infinity) ||
      (schema.pattern && !new RegExp(schema.pattern).test(value))) {
    return { status: 'invalid_arguments', message: `Проверь параметр ${parameter}.` };
  }

  const started = performance.now();
  try {
    const result = await run(value, excluded);
    console.info(`timing external_api.${name} ${Math.round(performance.now() - started)}ms`);
    const data = Array.isArray(result) ? result.filter((item) => !excluded.includes(String(item.id))) :
      excluded.includes(String(result?.id)) ? null : result;
    return data === null || (Array.isArray(data) && data.length === 0)
      ? { status: 'not_found' }
      : { status: 'ok', data };
  } catch (error) {
    console.info(`timing external_api.${name} ${Math.round(performance.now() - started)}ms`);
    return {
      status: 'unavailable',
      message: error.name === 'TimeoutError'
        ? 'Сервис не ответил вовремя.'
        : 'Не удалось получить данные внешнего сервиса.',
    };
  }
}
