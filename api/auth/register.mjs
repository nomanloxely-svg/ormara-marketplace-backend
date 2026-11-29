import { enforceAuthRateLimit } from '../../auth-rate-limit.mjs';
import { marketplaceApiHandler, readJsonBody, getClientIp } from '../../api-utils.mjs';
import { registerUser } from '../../user-auth.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';

export default marketplaceApiHandler(['POST'], async (request) => {
  const body = await readJsonBody(request);
  const client = createWixAdminClient();

  await enforceAuthRateLimit({
    client,
    kind: 'register',
    ipAddress: getClientIp(request),
  });
  await registerUser({
    client,
    email: body.email,
    password: body.password,
    apply: true,
  });

  return { status: 201, data: { registered: true } };
});
