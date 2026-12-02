import { createRequire } from 'node:module';
import { chmod, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const require = createRequire(import.meta.url);
const projectDir = fileURLToPath(new URL('.', import.meta.url));
const defaultMemoryFile = resolve(projectDir, 'memory.jsonl');
const requiredTools = ['open_nodes', 'create_entities', 'add_observations'];
const requestOptions = { timeout: 5_000 };
const maxPreferencesPerCall = 5;
const maxPreferenceLength = 200;

export const memoryTools = [
  {
    type: 'function',
    function: {
      name: 'read_preferences',
      description: 'Прочитать сохранённые кулинарные предпочтения текущего пользователя.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember_preferences',
      description: 'Запомнить явно сообщённые пользователем устойчивые кулинарные предпочтения.',
      parameters: {
        type: 'object',
        properties: {
          preferences: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: maxPreferenceLength },
            minItems: 1,
            maxItems: maxPreferencesPerCall,
          },
        },
        required: ['preferences'],
        additionalProperties: false,
      },
    },
  },
];

export function createPreferenceMemory({
  filePath = process.env.MEMORY_FILE_PATH || defaultMemoryFile,
} = {}) {
  const memoryFile = resolve(projectDir, filePath);
  let connection;
  let closed = false;

  function getClient() {
    if (closed) throw new Error('Память закрыта');
    if (connection) return connection;

    const attempt = (async () => {
      const packagePath = require.resolve('@modelcontextprotocol/server-memory/package.json');
      const entryPoint = resolve(dirname(packagePath), require(packagePath).bin['mcp-server-memory']);
      // The server preserves an existing file's mode when replacing it.
      const file = await open(memoryFile, 'a', 0o600);
      await file.close();
      if (process.platform !== 'win32') await chmod(memoryFile, 0o600);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [entryPoint],
        cwd: projectDir,
        env: { MEMORY_FILE_PATH: memoryFile },
        stderr: 'ignore',
      });
      const client = new Client({ name: 'food-mood', version: '1.0.0' });
      client.onclose = () => {
        if (connection === attempt) connection = undefined;
      };
      try {
        await client.connect(transport, requestOptions);
        const available = new Set();
        let cursor;
        do {
          const page = await client.listTools({ cursor }, requestOptions);
          for (const tool of page.tools) available.add(tool.name);
          cursor = page.nextCursor;
        } while (cursor && !requiredTools.every((name) => available.has(name)));

        if (!requiredTools.every((name) => available.has(name))) {
          throw new Error('MCP-сервер не предоставил инструменты памяти');
        }
        return client;
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
    })();

    connection = attempt;
    void attempt.catch(() => {
      if (connection === attempt) connection = undefined;
    });
    return attempt;
  }

  async function callTool(client, name, args) {
    const result = await client.callTool({ name, arguments: args }, undefined, requestOptions);
    if (result.isError || !result.structuredContent) throw new Error('Ошибка инструмента MCP');
    return result.structuredContent;
  }

  async function execute(userId, call) {
    const name = call.function?.name;
    if (call.type !== 'function' || !memoryTools.some((tool) => tool.function.name === name) ||
        !Number.isSafeInteger(userId) || userId <= 0) {
      return { status: 'invalid_arguments' };
    }

    let args;
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      return { status: 'invalid_arguments' };
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { status: 'invalid_arguments' };
    }
    const reading = name === 'read_preferences';
    const preferences = args.preferences;
    if (reading ? Object.keys(args).length !== 0 :
        Object.keys(args).length !== 1 || !Array.isArray(preferences) ||
        preferences.length < 1 || preferences.length > maxPreferencesPerCall ||
        preferences.some((item) => typeof item !== 'string' || !item.trim() ||
          item.length > maxPreferenceLength)) {
      return { status: 'invalid_arguments' };
    }
    console.log(`Вызов инструмента: ${name}`);

    // Идентификатор берётся из Telegram, модель не управляет адресом записи.
    const entityName = `telegram-user:${userId}`;
    try {
      const client = await getClient();
      if (reading) {
        const graph = await callTool(client, 'open_nodes', { names: [entityName] });
        const entity = graph.entities.find(({ name }) => name === entityName);
        return { status: 'ok', preferences: entity?.observations ?? [] };
      }
      await callTool(client, 'create_entities', {
        entities: [{ name: entityName, entityType: 'culinary_preferences', observations: [] }],
      });
      await callTool(client, 'add_observations', {
        observations: [{ entityName, contents: preferences.map((item) => item.trim()) }],
      });
      return { status: 'ok' };
    } catch {
      console.error('Ошибка доступа к долговременной памяти MCP.');
      return { status: 'unavailable' };
    }
  }

  async function close() {
    closed = true;
    const client = await connection?.catch(() => undefined);
    await client?.close();
  }

  return { execute, close };
}
