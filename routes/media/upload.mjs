import { ApiError, marketplaceApiHandler } from '../../api-utils.mjs';
import {
  cloudinaryFileId,
  deleteCloudinaryImage,
  getCloudinaryPublicId,
  isCloudinaryImageUrl,
  uploadCloudinaryImage,
} from '../../cloudinary-client.mjs';
import { createWixAdminClient } from '../../wix-admin.mjs';
import {
  MAX_IMAGE_BYTES,
  verifyUploadCapability,
} from '../../uploads.mjs';

export const config = { api: { bodyParser: false } };

function getHeader(request, name) {
  const value = request.headers?.[name.toLowerCase()];
  return typeof value === 'string' ? value : null;
}

async function readImageBody(request, expectedSize) {
  const contentType = getHeader(request, 'content-type');
  if (contentType !== request.upload.mimeType) {
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type does not match the upload ticket.');
  }

  const contentLength = getHeader(request, 'content-length');
  if (contentLength !== null && Number(contentLength) !== expectedSize) {
    throw new ApiError(400, 'invalid_upload', 'The image size does not match the upload ticket.');
  }

  const body = request.body;
  if (Buffer.isBuffer(body)) {
    if (body.length !== expectedSize || body.length > MAX_IMAGE_BYTES) {
      throw new ApiError(400, 'invalid_upload', 'The image size does not match the upload ticket.');
    }
    return body;
  }

  if (body !== undefined) {
    throw new ApiError(400, 'invalid_upload', 'The image upload body is invalid.');
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > expectedSize || total > MAX_IMAGE_BYTES) {
      throw new ApiError(413, 'payload_too_large', 'The image exceeds the upload size limit.');
    }
    chunks.push(buffer);
  }
  if (total !== expectedSize) {
    throw new ApiError(400, 'invalid_upload', 'The image size does not match the upload ticket.');
  }
  return Buffer.concat(chunks, total);
}

export function createImageUploadHandler({
  createClient = createWixAdminClient,
  uploadImage = uploadCloudinaryImage,
  deleteImage = deleteCloudinaryImage,
  getAppConfig,
} = {}) {
  return marketplaceApiHandler(['PUT'], async (request) => {
    const uploadId = getHeader(request, 'x-upload-id');
    const expiresAt = getHeader(request, 'x-upload-expires-at');
    const signature = getHeader(request, 'x-upload-signature');
    if (!verifyUploadCapability(uploadId, expiresAt, signature)) {
      throw new ApiError(401, 'unauthorized', 'The upload ticket is invalid or expired.');
    }

    const client = createClient();
    const upload = await client.items.get('UserUploads', uploadId);
    if (!upload) {
      throw new ApiError(404, 'upload_not_found', 'The upload ticket was not found.');
    }
    const publicId = getCloudinaryPublicId(upload.fileId);
    if (
      ['uploaded', 'ready'].includes(upload.status)
      && publicId
      && isCloudinaryImageUrl(upload.fileUrl)
    ) {
      return { data: { file: { id: publicId } } };
    }
    if (upload.status !== 'pending') {
      throw new ApiError(409, 'upload_unavailable', 'The upload ticket has already been used.');
    }
    if (new Date(upload.expiresAt).getTime() <= Date.now()) {
      throw new ApiError(410, 'upload_expired', 'The upload ticket has expired.');
    }

    request.upload = { mimeType: upload.mimeType };
    const bytes = await readImageBody(request, upload.sizeInBytes);
    if (!publicId) {
      throw new ApiError(409, 'upload_unavailable', 'The upload ticket is invalid.');
    }

    let uploaded;
    let uploadStarted = false;
    try {
      uploadStarted = true;
      uploaded = await uploadImage({ bytes, publicId });
      if (
        uploaded.publicId !== publicId
        || uploaded.sizeInBytes !== upload.sizeInBytes
        || !isCloudinaryImageUrl(uploaded.secureUrl)
      ) {
        throw new Error('Cloudinary image metadata did not match the upload ticket.');
      }
      const updated = await client.items.update('UserUploads', {
        _id: upload._id,
        userId: upload.userId,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        sizeInBytes: upload.sizeInBytes,
        status: 'uploaded',
        fileId: cloudinaryFileId(publicId),
        fileUrl: uploaded.secureUrl,
        quotaExpiresAt: upload.quotaExpiresAt,
        expiresAt: upload.expiresAt,
      });
      if (!updated) {
        throw new Error('Wix could not save the Cloudinary upload record.');
      }
    } catch (error) {
      if (uploadStarted) {
        await deleteImage(publicId);
      }
      throw error;
    }

    return { data: { file: { id: publicId } } };
  }, { getAppConfig });
}

export default createImageUploadHandler();
