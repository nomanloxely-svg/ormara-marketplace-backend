import { sendNotFound } from '../api-utils.mjs';
import appConfig from '../routes/app-config.mjs';
import areas from '../routes/areas.mjs';
import categories from '../routes/categories.mjs';
import cities from '../routes/cities.mjs';
import listing from '../routes/listings/[listingId].mjs';
import mineListings from '../routes/listings/mine.mjs';
import listings from '../routes/listings.mjs';
import login from '../routes/auth/login.mjs';
import logout from '../routes/auth/logout.mjs';
import register from '../routes/auth/register.mjs';
import currentUser from '../routes/me.mjs';
import upload from '../routes/media/upload.mjs';
import uploadUrl from '../routes/media/upload-url.mjs';

const STATIC_ROUTES = new Map([
  ['app-config', appConfig],
  ['areas', areas],
  ['auth/login', login],
  ['auth/logout', logout],
  ['auth/register', register],
  ['categories', categories],
  ['cities', cities],
  ['listings', listings],
  ['listings/mine', mineListings],
  ['media/upload', upload],
  ['media/upload-url', uploadUrl],
  ['me', currentUser],
]);

function decodePath(path) {
  return path
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
}

function resolveHandler(pathSegments, handlers) {
  const path = pathSegments.join('/');
  const staticHandler = handlers.get(path);
  if (staticHandler) return { handler: staticHandler };

  if (
    pathSegments.length === 2 &&
    pathSegments[0] === 'listings' &&
    pathSegments[1] !== 'mine'
  ) {
    return { handler: handlers.get('listings/:listingId'), listingId: pathSegments[1] };
  }
  return null;
}

export function createApiRouter(handlers = new Map([
  ...STATIC_ROUTES,
  ['listings/:listingId', listing],
])) {
  return async (request, response) => {
    let incomingUrl;
    let pathSegments;
    let handler;
    let listingId;
    try {
      incomingUrl = new URL(request.url, 'http://localhost');
      const rewrittenPath = incomingUrl.searchParams.get('__route');
      const path = rewrittenPath ?? incomingUrl.pathname.replace(/^\/api\/?/, '');
      pathSegments = decodePath(path);
      const resolved = resolveHandler(pathSegments, handlers);
      handler = resolved?.handler;
      listingId = resolved?.listingId;
    } catch {
      sendNotFound(response);
      return;
    }

    if (!handler) {
      sendNotFound(response);
      return;
    }

    incomingUrl.searchParams.delete('__route');
    const routePath = pathSegments.map(encodeURIComponent).join('/');
    request.url = `/api/${routePath}${incomingUrl.search}`;
    request.query = Object.fromEntries(incomingUrl.searchParams.entries());
    if (listingId !== undefined) {
      request.query.listingId = listingId;
    }
    await handler(request, response);
  };
}

export default createApiRouter();
