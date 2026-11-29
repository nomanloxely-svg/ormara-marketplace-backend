import { timingSafeEqual } from 'node:crypto';
import {
  ApiError,
  marketplaceApiHandler,
  getBearerToken,
  readJsonBody,
} from '../../api-utils.mjs';
import { cleanupExpiredData } from '../../data-maintenance.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';
import { getAppConfig as readAppConfig } from '../../app-config.mjs';
import { validateUserSession } from '../../user-sessions.mjs';
import {
  completeImageUpload,
  createImageUpload,
  validateImageUploadInput,
} from '../../uploads.mjs';

function isAuthorizedCronRequest(request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers?.authorization;
  if (!secret || typeof authorization !== 'string') {
    return false;
  }

  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const supplied = Buffer.from(authorization, 'utf8');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function createUploadUrlHandler({ getAppConfig = readAppConfig } = {}) {
  return marketplaceApiHandler(['GET', 'POST'], async (request) => {
    if (request.method === 'GET') {
      if (!isAuthorizedCronRequest(request)) {
        throw new ApiError(401, 'unauthorized', 'A valid cron authorization is required.');
      }

      return { data: await cleanupExpiredData(createWixAdminClient()) };
    }

    const token = getBearerToken(request);
    const client = createWixAdminClient();
    const session = await validateUserSession(token, { client });
    if (!session) {
      throw new ApiError(401, 'unauthorized', 'The bearer token is invalid or expired.');
    }

    const body = await readJsonBody(request);
    if (body.action === 'complete') {
      return {
        data: await completeImageUpload({
          client,
          userId: session.userId,
          uploadId: body.uploadId,
          fileId: body.fileId,
        }),
      };
    }

    if (body.action !== undefined && body.action !== 'create') {
      throw new ApiError(400, 'invalid_request', 'action must be "create" or "complete".');
    }

    validateImageUploadInput(body);
    return {
      data: await createImageUpload({
        client,
        userId: session.userId,
        mimeType: body.mimeType,
        sizeInBytes: body.sizeInBytes,
      }),
    };
  }, { getAppConfig });
}

export default createUploadUrlHandler();
