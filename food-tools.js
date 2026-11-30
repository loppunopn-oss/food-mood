const mealDb = 'https://www.themealdb.com/api/json/v1/';
const productApi = 'https://world.openfoodfacts.org/api/v2/product/';
const productFields = 'product_name_ru,product_name,ingredients_text_ru,ingredients_text,nutriments,allergens,allergens_tags';

async function fetchJson(url, { headers, allowNotFound = false } = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) });
  if (allowNotFound && response.status === 404) return null;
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
    ingredients,
    instructions: presentText(meal.strInstructions),
    photo: webLink(meal.strMealThumb),
    source: webLink(meal.strSource),
  };
}

async function searchRecipes(query) {
  const meals = await getMeals('search.php', 's', query);
  return meals.slice(0, 5).map(recipe);
}

async function getRecipeDetails(id) {
  const [meal] = await getMeals('lookup.php', 'i', id);
  return meal ? recipe(meal) : null;
}

async function findByIngredient(ingredient) {
  const meals = await getMeals('filter.php', 'i', ingredient.toLowerCase().replace(/\s+/g, '_'));
  const details = await Promise.allSettled(meals.slice(0, 3).map((meal) => getRecipeDetails(meal.idMeal)));
  const recipes = details.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
  const failure = details.find((result) => result.status === 'rejected');
  if (!recipes.length && failure) throw failure.reason;
  return recipes;
}

function nutrient(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

async function getProductInfo(barcode) {
  const url = new URL(`${barcode}.json`, productApi);
  url.searchParams.set('fields', productFields);
  const contact = process.env.FOOD_MOOD_CONTACT_EMAIL?.trim();
  const data = await fetchJson(url, {
    headers: { 'User-Agent': `FOOD-MOOD/1.0 (${contact || 'Telegram culinary assistant'})` },
    allowNotFound: true,
  });
  if (data === null || data.status === 0) return null;
  const product = data.product;
  if (!product || typeof product !== 'object') throw new Error('Некорректный ответ Open Food Facts');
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
    run: findByIngredient,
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

export async function executeFoodTool(call) {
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

  try {
    const data = await run(value);
    return data === null || (Array.isArray(data) && data.length === 0)
      ? { status: 'not_found' }
      : { status: 'ok', data };
  } catch (error) {
    return {
      status: 'unavailable',
      message: error.name === 'TimeoutError'
        ? 'Сервис не ответил вовремя.'
        : 'Не удалось получить данные внешнего сервиса.',
    };
  }
}
