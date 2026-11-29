import { ApiError, marketplaceApiHandler, getBearerToken } from '../api-utils.mjs';
import { serializeUser } from '../api-serializers.mjs';
import { createWixAdminClient } from '../wix-admin.mjs';
import { validateUserSession } from '../user-sessions.mjs';

export default marketplaceApiHandler(['GET'], async (request) => {
  const token = getBearerToken(request);
  const client = createWixAdminClient();
  const session = await validateUserSession(token, { client });
  if (!session) {
    throw new ApiError(401, 'unauthorized', 'The bearer token is invalid or expired.');
  }

  const user = await client.items.get('Users', session.userId);
  if (!user || user.isActive !== true) {
    throw new ApiError(401, 'unauthorized', 'The authenticated user is unavailable.');
  }

  return { data: serializeUser(user) };
});
