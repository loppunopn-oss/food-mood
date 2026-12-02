import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = fileURLToPath(new URL('./my-mcp-server.js', import.meta.url));
const requestOptions = { timeout: 5_000 };

export function createKitchenMcp() {
  let connection;
  let closed = false;

  function connect() {
    if (closed) throw new Error('Кулинарный MCP-клиент закрыт');
    if (connection) return connection;

    const client = new Client({ name: 'food-mood-kitchen-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      stderr: 'ignore',
    });
    const attempt = (async () => {
      try {
        await client.connect(transport, requestOptions);
        const { tools } = await client.listTools(undefined, requestOptions);
        const definitions = tools.map(({ name, description, inputSchema }) => ({
          type: 'function',
          function: { name, description, parameters: inputSchema },
        }));
        return { client, definitions };
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
    })();

    connection = attempt;
    const forgetConnection = () => {
      if (connection === attempt) connection = undefined;
    };
    client.onclose = forgetConnection;
    void attempt.catch(forgetConnection);
    return attempt;
  }

  async function listTools() {
    try {
      return (await connect()).definitions;
    } catch {
      console.error('Кулинарные инструменты MCP недоступны.');
      return [];
    }
  }

  async function execute(call) {
    const started = performance.now();
    let args;
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      return { status: 'invalid_arguments', message: 'Передайте аргументы в формате JSON.' };
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { status: 'invalid_arguments', message: 'Передайте аргументы в виде объекта.' };
    }

    try {
      const { client, definitions } = await connect();
      const name = call.function.name;
      if (call.type !== 'function' || !definitions.some((tool) => tool.function.name === name)) {
        return { status: 'invalid_arguments', message: 'Неизвестный кулинарный инструмент.' };
      }
      console.log(`Вызов инструмента: ${name}`);
      const result = await client.callTool({ name, arguments: args }, undefined, requestOptions);
      console.info(`timing mcp.kitchen.${name} ${Math.round(performance.now() - started)}ms`);
      if (result.isError) {
        return { status: 'invalid_arguments', message: 'Проверьте аргументы и допустимость числовых значений.' };
      }
      if (!result.structuredContent) throw new Error('Отсутствует результат расчёта');
      return { status: 'ok', data: result.structuredContent };
    } catch {
      console.info(`timing mcp.kitchen.${call.function?.name ?? 'unknown'} ${Math.round(performance.now() - started)}ms`);
      console.error('Ошибка вызова кулинарного инструмента MCP.');
      return { status: 'unavailable', message: 'Кулинарный инструмент временно недоступен.' };
    }
  }

  async function close() {
    closed = true;
    const session = await connection?.catch(() => undefined);
    await session?.client.close();
  }

  return { listTools, execute, close };
}
