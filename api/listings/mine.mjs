import {
  ApiError,
  marketplaceApiHandler,
  getBearerToken,
  getQueryParam,
} from '../../api-utils.mjs';
import { serializeListing } from '../../api-serializers.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';
import { getAppConfig as readAppConfig } from '../../app-config.mjs';
import { listUserListingsPage } from '../../listings.mjs';
import { validateUserSession } from '../../user-sessions.mjs';

function getIntegerQueryParam(request, name, defaultValue, maximum) {
  const value = getQueryParam(request, name);
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new ApiError(400, 'invalid_request', `${name} must be a non-negative integer.`);
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new ApiError(400, 'invalid_request', `${name} must not exceed ${maximum}.`);
  }
  return parsed;
}

export function createMineListingsHandler({
  createClient = createWixAdminClient,
  getAppConfig = () => readAppConfig({ client: createClient() }),
} = {}) {
  return marketplaceApiHandler(['GET'], async (request) => {
    const token = getBearerToken(request);
    const client = createClient();
    const session = await validateUserSession(token, { client });
    if (!session) {
      throw new ApiError(401, 'unauthorized', 'The bearer token is invalid or expired.');
    }

    const limit = getIntegerQueryParam(request, 'limit', 20, 50);
    if (limit < 1) {
      throw new ApiError(400, 'invalid_request', 'limit must be between 1 and 50.');
    }
    const offset = getIntegerQueryParam(request, 'offset', 0, 100000);
    const page = await listUserListingsPage({
      client,
      userId: session.userId,
      limit,
      offset,
    });

    return {
      data: page.items.map(serializeListing),
      pagination: {
        limit,
        offset,
        hasMore: page.hasNext,
        nextOffset: page.hasNext ? offset + limit : null,
      },
    };
  }, { getAppConfig });
}

export default createMineListingsHandler();
