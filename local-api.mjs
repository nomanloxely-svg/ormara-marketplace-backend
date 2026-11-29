import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import areas from './api/areas.mjs';
import categories from './api/categories.mjs';
import cities from './api/cities.mjs';
import listing from './api/listings/[listingId].mjs';
import mineListings from './api/listings/mine.mjs';
import listings from './api/listings.mjs';
import login from './api/auth/login.mjs';
import logout from './api/auth/logout.mjs';
import register from './api/auth/register.mjs';
import currentUser from './api/me.mjs';
import upload from './api/media/upload.mjs';
import uploadUrl from './api/media/upload-url.mjs';
import { sendNotFound } from './api-utils.mjs';

const routes = new Map([
  ['/api/auth/register', register],
  ['/api/auth/login', login],
  ['/api/auth/logout', logout],
  ['/api/me', currentUser],
  ['/api/categories', categories],
  ['/api/cities', cities],
  ['/api/areas', areas],
  ['/api/listings/mine', mineListings],
  ['/api/listings', listings],
  ['/api/media/upload-url', uploadUrl],
  ['/api/media/upload', upload],
]);

export function createLocalApiServer() {
  return createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    request.query = Object.fromEntries(url.searchParams.entries());
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const staticHandler = routes.get(path);
    if (staticHandler) {
      void staticHandler(request, response);
      return;
    }

    const listingMatch = /^\/api\/listings\/([^/]+)$/.exec(path);
    if (listingMatch) {
      try {
        request.query.listingId = decodeURIComponent(listingMatch[1]);
      } catch {
        sendNotFound(response);
        return;
      }
      void listing(request, response);
      return;
    }

    sendNotFound(response);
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
