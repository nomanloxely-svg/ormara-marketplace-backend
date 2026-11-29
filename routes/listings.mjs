import {
  ApiError,
  marketplaceApiHandler,
  getBearerToken,
  getQueryParam,
  readJsonBody,
} from '../api-utils.mjs';
import { serializeListing } from '../api-serializers.mjs';
import { getAppConfig as readAppConfig } from '../app-config.mjs';
import { createWixAdminClient } from '../wix-admin.mjs';
import { createListing, listListingsPage } from '../listings.mjs';

const LISTING_TYPES = new Set(['sale', 'wanted']);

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

export function createListingsHandler({
  createClient = createWixAdminClient,
  getAppConfig = () => readAppConfig({ client: createClient() }),
} = {}) {
  return marketplaceApiHandler(['GET', 'POST'], async (request) => {
    const client = createClient();

    if (request.method === 'GET') {
      const categoryId = getQueryParam(request, 'categoryId');
      const areaId = getQueryParam(request, 'areaId');
      const searchValue = getQueryParam(request, 'search');
      const search = searchValue?.trim() || undefined;
      if (search && search.length > 100) {
        throw new ApiError(400, 'invalid_request', 'search must not exceed 100 characters.');
      }
      const listingType = getQueryParam(request, 'listingType') ?? 'sale';
      if (!LISTING_TYPES.has(listingType)) {
        throw new ApiError(400, 'invalid_request', 'listingType must be either "sale" or "wanted".');
      }
      const limit = getIntegerQueryParam(request, 'limit', 20, 50);
      if (limit < 1) {
        throw new ApiError(400, 'invalid_request', 'limit must be between 1 and 50.');
      }
      const offset = getIntegerQueryParam(request, 'offset', 0, 100000);
      const page = await listListingsPage({
        client,
        categoryId,
        areaId,
        listingType,
        search,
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
    }

    const token = getBearerToken(request);
    const listing = await createListing({
      client,
      sessionToken: token,
      listing: await readJsonBody(request),
    });
    if (!listing?._id) {
      throw new ApiError(500, 'internal_error', 'Wix did not return the created listing.');
    }

    return { status: 201, data: serializeListing(listing) };
  }, { getAppConfig });
}

export default createListingsHandler();
