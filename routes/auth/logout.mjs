import { ApiError, marketplaceApiHandler, getBearerToken } from '../../api-utils.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';
import { logoutUserSession } from '../../user-sessions.mjs';

export default marketplaceApiHandler(['POST'], async (request) => {
  const token = getBearerToken(request);
  const client = createWixAdminClient();
  if (!(await logoutUserSession(token, { client }))) {
    throw new ApiError(401, 'unauthorized', 'The bearer token is invalid or expired.');
  }

  return { data: { loggedOut: true } };
});
