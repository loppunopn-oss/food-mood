const units = [
  ['г', 'g|grams?|gr|grammes?'], ['кг', 'kg|kilograms?'], ['мг', 'mg|milligrams?'],
  ['мл', 'ml|millilit(?:er|re)s?'], ['л', 'l|lit(?:er|re)s?'],
  ['ч. л.', 'tsp|teaspoons?'], ['ст. л.', 'tbsp|tablespoons?|tbs'],
  ['чашка', 'cups?'], ['щепотка', 'pinch(?:es)?'], ['шт.', 'pcs?|pieces?'],
  ['зубчик', 'cloves?'], ['ломтик', 'slices?'], ['пучок', 'bunch(?:es)?'],
  ['горсть', 'handfuls?'], ['банка', 'cans?|tins?'], ['упаковка', 'packs?|packets?|packages?'],
  ['унция', 'oz|ounces?'], ['фунт', 'lbs?|pounds?'], ['капля', 'drops?'],
].map(([unit, aliases]) => [new RegExp(`^(?:${aliases})$`, 'iu'), unit]);
const fractions = { '½': '1/2', '¼': '1/4', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅛': '1/8' };
const commonNames = {
  salt: 'соль', pepper: 'перец', 'black pepper': 'чёрный перец', rice: 'рис', water: 'вода',
  sugar: 'сахар', flour: 'мука', butter: 'сливочное масло', milk: 'молоко', egg: 'яйцо',
  eggs: 'яйца', onion: 'лук', onions: 'лук', garlic: 'чеснок', chicken: 'курица',
  'chicken breast': 'куриная грудка', 'olive oil': 'оливковое масло', potato: 'картофель',
  potatoes: 'картофель', tomato: 'помидор', tomatoes: 'помидоры', carrot: 'морковь',
  spaghetti: 'спагетти', bacon: 'бекон', pecorino: 'пекорино',
  'egg yolk': 'яичный желток', 'egg yolks': 'яичные желтки',
  rice: 'рис', water: 'вода', 'chicken thigh': 'куриное бедро', shrimp: 'креветки', prawns: 'креветки',
  flour: 'мука', cocoa: 'какао', banana: 'банан', bananas: 'бананы', 'baking powder': 'разрыхлитель',
  'tomato purée': 'томатное пюре', 'tomato puree': 'томатное пюре', tomatoes: 'помидоры', onion: 'лук',
  onions: 'лук', butter: 'сливочное масло', 'cream cheese': 'сливочный сыр', 'double cream': 'сливки',
};

export function localizeIngredient(item, translation) {
  const name = translation && /\p{Script=Cyrillic}/u.test(translation)
    ? translation : Object.hasOwn(commonNames, item.name.toLowerCase()) && commonNames[item.name.toLowerCase()];
  return { ...item, sourceName: item.name, name: name && /\p{Script=Cyrillic}/u.test(name)
    ? name : 'Ингредиент (название в источнике)' };
}

export function measuredIngredients(ingredients) {
  const measured = [];
  const other = [];
  for (const { name, amount: original } of ingredients) {
    let value = original?.trim().toLowerCase();
    if (/^(?:to taste|as required|as needed|for serving|to serve)\.?$/iu.test(value)) {
      value = value.startsWith('to taste') ? 'По вкусу' : 'По необходимости';
    }
    const match = value?.replace(/[½¼¾⅓⅔⅛]/gu, (fraction) => ` ${fractions[fraction]}`).trim()
      .match(/^(?:(\d+)\s+)?(\d+(?:[.,]\d+)?)(?:\s*\/\s*(\d+))?\s*(.*?)$/u)
      ?? (['pinch', 'handful', 'dash', 'bunch'].includes(value) ? [value] : undefined);
    if (match) {
      const [, whole = '0', quantity = '1', divisor = '1', rawUnit = value] = match;
      const cleanUnit = rawUnit.replace(/(?<=[a-z])\./gu, '').replace(/^(?:large|small|medium)$/u, '');
      const unit = units.find(([pattern]) => pattern.test(cleanUnit))?.[1]
        ?? (cleanUnit === 'dash' ? 'щепотка' : cleanUnit || 'шт.');
      const amount = Number(whole) + Number(quantity.replace(',', '.')) / Number(divisor);
      if (Number.isFinite(amount) && !/[a-z\d]/iu.test(unit) && !name.includes('(название в источнике)')) {
        measured.push({ name, amount, unit });
        continue;
      }
    }
    other.push({ name, amount: value && !/[a-z]/iu.test(value) ? value : undefined });
  }
  return { measured, other };
}
