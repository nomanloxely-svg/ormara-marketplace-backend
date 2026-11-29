import { enforceAuthRateLimit } from '../../auth-rate-limit.mjs';
import { ApiError, marketplaceApiHandler, getClientIp, readJsonBody } from '../../api-utils.mjs';
import { loginUser } from '../../user-auth.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';

export default marketplaceApiHandler(['POST'], async (request) => {
  const body = await readJsonBody(request);
  const client = createWixAdminClient();

  await enforceAuthRateLimit({
    client,
    kind: 'login',
    ipAddress: getClientIp(request),
    email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : '',
  });

  const session = await loginUser({
    client,
    email: body.email,
    password: body.password,
  });
  if (!session) {
    throw new ApiError(401, 'invalid_credentials', 'Invalid credentials or inactive account.');
  }

  return {
    data: {
      token: session.token,
      tokenType: 'Bearer',
      expiresAt: session.expiresAt,
    },
  };
});
