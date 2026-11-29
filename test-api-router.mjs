import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import apiRouter, { createApiRouter } from './api/router.mjs';

function getFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? getFiles(path) : [path];
  });
}

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
    },
  };
}

const calls = [];
const handler = (name) => async (request, response) => {
  calls.push({ name, url: request.url, method: request.method, query: request.query });
  response.end('ok');
};
const router = createApiRouter(new Map([
  ['app-config', handler('app-config')],
  ['listings/mine', handler('mine')],
  ['listings/:listingId', handler('listing')],
]));

const rewrittenResponse = createResponse();
await router(
  { method: 'GET', url: '/api/router?__route=app-config&active=true' },
  rewrittenResponse,
);
assert.equal(calls[0].name, 'app-config');
assert.equal(calls[0].url, '/api/app-config?active=true');
assert.equal(calls[0].query.active, 'true');

const mineResponse = createResponse();
await router(
  { method: 'GET', url: '/api/router?__route=listings%2Fmine' },
  mineResponse,
);
assert.equal(calls[1].name, 'mine');

const listingRequest = {
  method: 'PATCH',
  url: '/api/listings/listing-42?listingId=other&include=images',
};
await router(listingRequest, createResponse());
assert.equal(calls[2].name, 'listing');
assert.equal(calls[2].url, '/api/listings/listing-42?listingId=other&include=images');
assert.equal(calls[2].query.listingId, 'listing-42');
assert.equal(calls[2].method, 'PATCH');

for (const path of [
  'app-config',
  'areas',
  'auth/login',
  'auth/logout',
  'auth/register',
  'categories',
  'cities',
  'listings',
  'listings/mine',
  'listings/listing-42',
  'media/upload',
  'media/upload-url',
  'me',
]) {
  const response = createResponse();
  await apiRouter({ method: 'OPTIONS', url: `/api/${path}` }, response);
  assert.equal(response.statusCode, 405, `/${path} must dispatch to its existing handler`);
}

const missingResponse = createResponse();
await router({ method: 'GET', url: '/api/not-a-route' }, missingResponse);
assert.equal(missingResponse.statusCode, 404);
assert.equal(JSON.parse(missingResponse.body).error.code, 'not_found');

const root = fileURLToPath(new URL('.', import.meta.url));
const config = JSON.parse(readFileSync(resolve(root, 'vercel.json'), 'utf8'));
assert.deepEqual(config.rewrites, [{
  source: '/api/:path*',
  destination: '/api/router?__route=:path*',
}]);
assert.deepEqual(
  getFiles(resolve(root, 'api')).map((file) => file.slice(resolve(root, 'api').length + 1)),
  ['router.mjs'],
);

console.log('API router, Vercel rewrite, and single-function count tests passed.');
