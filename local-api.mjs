import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import apiRouter from './api/router.mjs';

export function createLocalApiServer() {
  return createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    request.query = Object.fromEntries(url.searchParams.entries());
    void apiRouter(request, response);
  });
}

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const server = createLocalApiServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Local API listening at http://127.0.0.1:${port}/api`);
  });
  process.once('SIGINT', () => {
    server.close(() => process.exit(0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`Local API failed: ${message}`);
    process.exitCode = 1;
  });
}
