import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'food-mood-kitchen', version: '1.0.0' });
const quantity = z.number().nonnegative();
const ingredient = z.strictObject({
  name: z.string().trim().min(1),
  amount: quantity,
  unit: z.string().trim().min(1),
});
const nutrition = z.strictObject({
  energyKcal: quantity.optional(),
  proteinsG: quantity.optional(),
  fatG: quantity.optional(),
  carbohydratesG: quantity.optional(),
});

function checkedQuantity(value) {
  if (!Number.isFinite(value)) throw new RangeError();
  return value;
}

function registerCalculation(name, description, inputSchema, calculate) {
  // SDK выдаёт JSON Schema в tools/list и проверяет arguments через Zod при tools/call.
  server.registerTool(name, { description, inputSchema }, (args) => {
    try {
      const data = calculate(args);
      return {
        structuredContent: data,
        content: [{ type: 'text', text: JSON.stringify(data) }],
      };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return {
        isError: true,
        content: [{ type: 'text', text: 'Числовой результат выходит за допустимый диапазон.' }],
      };
    }
  });
}

registerCalculation(
  'scale_ingredients',
  'Пересчитать ингредиенты с исходного числа порций на целевое. Передавай только известные количества, сохраняя исходные единицы.',
  z.strictObject({
    originalServings: z.number().positive(),
    targetServings: z.number().positive(),
    ingredients: z.array(ingredient).min(1),
  }),
  ({ originalServings, targetServings, ingredients }) => {
    const ratio = checkedQuantity(targetServings / originalServings);
    return {
      ingredients: ingredients.map(({ name, amount, unit }) => ({
        name, amount: checkedQuantity(amount * ratio), unit,
      })),
    };
  },
);

registerCalculation(
  'calculate_nutrition',
  'Рассчитать калории и БЖУ на заданный вес из известных показателей на 100 г. Пропускай отсутствующие показатели и сохраняй явно указанные нули.',
  z.strictObject({ weightG: quantity, per100g: nutrition }),
  ({ weightG, per100g }) => ({
    weightG,
    nutrition: Object.fromEntries(Object.entries(per100g).map(([field, value]) => [
      field, checkedQuantity(value * (weightG / 100)),
    ])),
  }),
);

const units = new Map([
  ['г', 'g', 1, 'г', 'г.', 'грамм', 'грамма', 'граммов', 'gram', 'grams'],
  ['г', 'kg', 1000, 'кг', 'кг.', 'килограмм', 'килограмма', 'килограммов', 'kilogram', 'kilograms'],
  ['г', 'mg', 0.001, 'мг', 'мг.', 'миллиграмм', 'миллиграмма', 'миллиграммов', 'milligram', 'milligrams'],
  ['мл', 'ml', 1, 'мл', 'мл.', 'миллилитр', 'миллилитра', 'миллилитров', 'milliliter', 'milliliters'],
  ['мл', 'l', 1000, 'л', 'л.', 'литр', 'литра', 'литров', 'liter', 'liters'],
  ['шт.', 'pc', 1, 'шт', 'шт.', 'штука', 'штуки', 'штук', 'pcs', 'piece', 'pieces'],
].flatMap(([unit, symbol, factor, ...aliases]) =>
  [symbol, ...aliases].map((alias) => [alias, { unit, factor }]),
));

function normalizeText(text) {
  return text.toLowerCase().replace(/\s+/gu, ' ');
}

registerCalculation(
  'create_shopping_list',
  'Объединить ингредиенты из нескольких рецептов. Одинаковые названия суммируются в совместимых единицах. Масса, объём и штуки учитываются отдельно.',
  z.strictObject({ recipes: z.array(z.array(ingredient).min(1)).min(1) }),
  ({ recipes }) => {
    const shoppingList = new Map();
    for (const ingredients of recipes) {
      for (const { name, amount, unit } of ingredients) {
        const normalizedUnit = normalizeText(unit);
        const measure = units.get(normalizedUnit) ?? { unit: normalizedUnit, factor: 1 };
        const key = JSON.stringify([normalizeText(name), measure.unit]);
        const item = shoppingList.get(key) ?? { name, amount: 0, unit: measure.unit };
        item.amount = checkedQuantity(item.amount + amount * measure.factor);
        shoppingList.set(key, item);
      }
    }
    return { ingredients: [...shoppingList.values()] };
  },
);

let closing;
function closeServer() {
  closing ??= server.close().catch(() => {
    console.error('Ошибка остановки кулинарного MCP-сервера.');
    process.exitCode = 1;
  });
  return closing;
}

try {
  await server.connect(new StdioServerTransport());
  process.stdin.once('end', closeServer);
  process.once('SIGINT', closeServer);
  process.once('SIGTERM', closeServer);
} catch {
  console.error('Не удалось запустить кулинарный MCP-сервер.');
  process.exitCode = 1;
  await closeServer();
}
