import 'dotenv/config';
import { Bot } from 'grammy';
import OpenAI from 'openai';
import { registerBotHandlers } from './bot-handlers.js';
import { createPreferenceMemory } from './memory.js';
import { createKitchenMcp } from './kitchen-mcp.js';
import { createAccessControl } from './access-control.js';

const requiredVariables = ['TELEGRAM_BOT_TOKEN', 'LLM_API_KEY', 'LLM_BASE_URL', 'MODEL', 'OWNER_TELEGRAM_ID'];
const missingVariables = requiredVariables.filter((name) => !process.env[name]?.trim());

if (missingVariables.length) {
  console.error(`Заполните переменные окружения: ${missingVariables.join(', ')}.`);
  process.exit(1);
}

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN.trim());
const llm = new OpenAI({
  apiKey: process.env.LLM_API_KEY.trim(),
  baseURL: process.env.LLM_BASE_URL.trim(),
  timeout: 45_000,
  maxRetries: 0,
});
const model = process.env.MODEL.trim();
const memory = createPreferenceMemory();
const kitchen = createKitchenMcp();
const access = createAccessControl();
registerBotHandlers(bot, { llm, model, memory, kitchen, access });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (bot.isRunning()) {
      void bot.stop().catch(() => console.error('Ошибка остановки Telegram-бота.'));
    }
  });
}

try {
  await bot.start({
    onStart: ({ username }) => console.log(`FOOD MOOD запущен: @${username}`),
  });
} catch (error) {
  console.error('Не удалось запустить Telegram-бота. Проверьте токен и подключение к Telegram.', error.name);
  process.exitCode = 1;
} finally {
  await Promise.all([memory.close().catch(() => {
    console.error('Ошибка остановки сервера памяти MCP.');
    process.exitCode = 1;
  }), kitchen.close().catch(() => {
    console.error('Ошибка остановки кулинарного MCP-сервера.');
    process.exitCode = 1;
  })]);
}
