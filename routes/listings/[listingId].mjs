import {
  ApiError,
  marketplaceApiHandler,
  getBearerToken,
  getListingId,
  readJsonBody,
} from '../../api-utils.mjs';
import { serializeListing } from '../../api-serializers.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';
import { deleteListing, getListingById, updateListing } from '../../listings.mjs';
import { validateUserSession } from '../../user-sessions.mjs';

function getReferenceId(reference) {
  if (typeof reference === 'string') {
    return reference;
  }
  if (reference && typeof reference === 'object') {
    if (typeof reference._id === 'string') {
      return reference._id;
    }
    if (typeof reference.id === 'string') {
      return reference.id;
    }
  }
  return null;
}

export default marketplaceApiHandler(['GET', 'PATCH', 'DELETE'], async (request) => {
  const listingId = getListingId(request);
  const client = createWixAdminClient();

  if (request.method === 'GET') {
    const listing = await getListingById({ client, listingId });
    if (!listing) {
      throw new ApiError(404, 'not_found', 'The approved listing was not found.');
    }

    if (listing.status !== 'approved') {
      // Public reads remain approved-only; owners may retrieve their own pending listing.
      const authorization = request.headers?.authorization;
      if (typeof authorization !== 'string') {
        throw new ApiError(404, 'not_found', 'The approved listing was not found.');
      }

      const session = await validateUserSession(getBearerToken(request), { client });
      if (!session || getReferenceId(listing.userId) !== session.userId) {
        throw new ApiError(404, 'not_found', 'The approved listing was not found.');
      }
    }

    return { data: serializeListing(listing) };
  }

  const token = getBearerToken(request);
  if (request.method === 'PATCH') {
    const listing = await updateListing({
      client,
      sessionToken: token,
      listingId,
      updates: await readJsonBody(request),
    });
    return { data: serializeListing(listing) };
  }

  await deleteListing({ client, sessionToken: token, listingId });
  return { data: { id: listingId, deleted: true } };
});
