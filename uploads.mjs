import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import { ApiError } from './api-utils.mjs';
import {
  assertCloudinaryConfigured,
  cloudinaryFileId,
  getCloudinaryPublicId,
  isCloudinaryImageUrl,
} from './cloudinary-client.mjs';

export const MAX_IMAGE_COUNT = 3;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const USER_UPLOAD_LIMIT = 10;
export const USER_UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
export const UNATTACHED_UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const MIME_TYPES = {
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.jfif': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp',
};
const MIME_EXTENSIONS = {
  'image/bmp': '.bmp',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/tiff': '.tif',
  'image/webp': '.webp',
};
const IMAGE_REFERENCE_PATTERN = /^wix:image:\/\/v1\/[^/\s?#]+\/[^?#\s]+(?:#[^\s]*)?$/;
const WIX_IMAGE_URL_PATTERN = /^https:\/\/static\.wixstatic\.com\/media\/[^\s]+$/i;
const UPLOADS_COLLECTION = 'UserUploads';
const RESERVATION_ATTEMPTS = 12;
const UPLOAD_CAPABILITY_TTL_MS = 15 * 60 * 1000;

function getLimitSecret() {
  const secret = process.env.AUTH_RATE_LIMIT_SECRET || process.env.WIX_API_KEY;
  if (!secret) {
    throw new Error('Missing WIX_API_KEY or AUTH_RATE_LIMIT_SECRET for upload quota protection.');
  }
  return secret;
}

function getUserQuotaKey(userId) {
  return createHmac('sha256', getLimitSecret())
    .update(`upload:user:${userId}`, 'utf8')
    .digest('hex');
}

function getReservationId(keyHash, windowStart, slot) {
  const hex = createHmac('sha256', getLimitSecret())
    .update(`${keyHash}:${windowStart}:${slot}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function getMediaFileId(source) {
  if (typeof source !== 'string') {
    return null;
  }

  const imageReference = /^wix:image:\/\/v1\/([^/]+)\//.exec(source);
  if (imageReference) {
    return imageReference[1];
  }

  try {
    const url = new URL(source);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'static.wixstatic.com') {
      return null;
    }
    const segments = url.pathname.split('/');
    return segments[1] === 'media' && segments[2] ? decodeURIComponent(segments[2]) : null;
  } catch {
    return null;
  }
}

export { getMediaFileId };

export function getImageSource(image) {
  return typeof image === 'string'
    ? image
    : image && typeof image === 'object' && !Array.isArray(image)
      ? image.src
      : null;
}

export function getListingImageSources(listing) {
  if (typeof listing?.imageUrls === 'string') {
    let sources;
    try {
      sources = JSON.parse(listing.imageUrls);
    } catch {
      throw new Error('A listing has invalid image URL data.');
    }
    if (
      !Array.isArray(sources)
      || sources.some((source) => typeof source !== 'string')
      || sources.length > MAX_IMAGE_COUNT
    ) {
      throw new Error('A listing has invalid image URL data.');
    }
    return sources;
  }
  return (listing?.images ?? []).map(getImageSource).filter((source) => typeof source === 'string');
}

function getUploadSignature(uploadId, expiresAt) {
  return createHmac('sha256', getLimitSecret())
    .update(`cloudinary-upload:${uploadId}:${expiresAt}`, 'utf8')
    .digest('hex');
}

export function verifyUploadCapability(uploadId, expiresAt, signature) {
  if (
    typeof uploadId !== 'string'
    || uploadId.length === 0
    || typeof expiresAt !== 'string'
    || !/^\d{13}$/.test(expiresAt)
    || typeof signature !== 'string'
    || !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

  const expiry = Number(expiresAt);
  const now = Date.now();
  if (expiry <= now || expiry > now + UPLOAD_CAPABILITY_TTL_MS + 30_000) {
    return false;
  }
  const expected = Buffer.from(getUploadSignature(uploadId, expiresAt), 'hex');
  const supplied = Buffer.from(signature, 'hex');
  return timingSafeEqual(expected, supplied);
}

function getUploadEndpoint(apiBaseUrl) {
  const configuredBaseUrl = apiBaseUrl
    || process.env.API_BASE_URL
    || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  if (!configuredBaseUrl) {
    throw new ApiError(
      503,
      'media_upload_unavailable',
      'The public API URL is not configured for image uploads.',
    );
  }

  let url;
  try {
    url = new URL(configuredBaseUrl);
  } catch {
    throw new ApiError(503, 'media_upload_unavailable', 'The public API URL is invalid.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ApiError(503, 'media_upload_unavailable', 'The public API URL must use HTTPS.');
  }
  return `${url.origin}/api/media/upload`;
}

function getCreatedDate(item) {
  const timestamp = new Date(item._createdDate).getTime();
  if (!Number.isFinite(timestamp)) {
    throw new Error('A UserUploads item is missing its Wix creation timestamp.');
  }
  return timestamp;
}

async function getActiveUploads(client, userId, now) {
  const result = await client.items
    .query(UPLOADS_COLLECTION)
    .eq('userId', userId)
    .gt('quotaExpiresAt', new Date(now))
    .ascending('_createdDate')
    .limit(USER_UPLOAD_LIMIT)
    .find({ consistentRead: true });
  return result.items ?? [];
}

async function getNextWindowAnchor(client, userId, active, now) {
  if (active.length > 0) {
    return Math.min(...active.map(getCreatedDate));
  }

  const history = await client.items
    .query(UPLOADS_COLLECTION)
    .eq('userId', userId)
    .descending('_createdDate')
    .limit(1)
    .find({ consistentRead: true });
  const latest = history.items?.[0];
  if (latest) {
    const expiry = new Date(latest.quotaExpiresAt).getTime();
    if (!Number.isFinite(expiry)) {
      throw new Error('A UserUploads item is missing its quota expiry.');
    }
    return expiry;
  }

  return Math.floor(now / USER_UPLOAD_WINDOW_MS) * USER_UPLOAD_WINDOW_MS;
}

async function reserveUploadRecord(client, userId, mimeType, sizeInBytes) {
  const now = Date.now();
  const keyHash = getUserQuotaKey(userId);
  const extension = MIME_EXTENSIONS[mimeType];
  const fileName = `upload-${randomUUID()}${extension}`;

  for (let attempt = 0; attempt < RESERVATION_ATTEMPTS; attempt += 1) {
    const active = await getActiveUploads(client, userId, now);
    if (active.length >= USER_UPLOAD_LIMIT) {
      const earliestExpiry = Math.min(
        ...active.map((item) => new Date(item.quotaExpiresAt).getTime()),
      );
      const retryAfter = Math.max(1, Math.ceil((earliestExpiry - now) / 1000));
      throw new ApiError(
        429,
        'upload_limit_reached',
        'The upload limit is 10 images per user in a rolling 24-hour period.',
        { 'Retry-After': String(retryAfter) },
      );
    }

    const windowStart = await getNextWindowAnchor(client, userId, active, now);
    const id = getReservationId(keyHash, windowStart, active.length);
    const record = {
      _id: id,
      userId,
      fileName,
      mimeType,
      sizeInBytes,
      status: 'pending',
      quotaExpiresAt: new Date(now + USER_UPLOAD_WINDOW_MS),
      expiresAt: new Date(now + UNATTACHED_UPLOAD_RETENTION_MS),
    };

    try {
      return await client.items.insert(UPLOADS_COLLECTION, record);
    } catch (error) {
      const existing = await client.items.get(UPLOADS_COLLECTION, id);
      if (!existing) {
        throw error;
      }
    }
  }

  throw new Error('Could not reserve an upload quota slot after concurrent requests.');
}

function getUploadRecordId(upload) {
  if (typeof upload?._id !== 'string') {
    throw new Error('The UserUploads item is missing its Wix item ID.');
  }
  return upload._id;
}

export async function createImageUpload({
  client,
  userId,
  mimeType,
  sizeInBytes,
  apiBaseUrl,
} = {}) {
  assertCloudinaryConfigured();
  const uploadUrl = getUploadEndpoint(apiBaseUrl);
  const upload = await reserveUploadRecord(client, userId, mimeType, sizeInBytes);
  try {
    const publicId = `ormara_uploads/${upload._id}`;
    const fileId = cloudinaryFileId(publicId);
    const updated = await client.items.update(UPLOADS_COLLECTION, {
      _id: upload._id,
      userId,
      fileName: upload.fileName,
      mimeType,
      sizeInBytes,
      status: 'pending',
      fileId,
      quotaExpiresAt: upload.quotaExpiresAt,
      expiresAt: upload.expiresAt,
    });
    if (!updated) {
      throw new Error('Wix could not save the Cloudinary upload ticket.');
    }

    const expiresAt = String(Date.now() + UPLOAD_CAPABILITY_TTL_MS);
    return {
      uploadId: getUploadRecordId(upload),
      uploadUrl,
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'X-Upload-Id': upload._id,
        'X-Upload-Expires-At': expiresAt,
        'X-Upload-Signature': getUploadSignature(upload._id, expiresAt),
      },
    };
  } catch (error) {
    await client.items.remove(UPLOADS_COLLECTION, getUploadRecordId(upload));
    throw error;
  }
}

export async function completeImageUpload({ client, userId, uploadId, fileId }) {
  if (
    typeof uploadId !== 'string'
    || uploadId.length === 0
    || typeof fileId !== 'string'
    || fileId.length === 0
  ) {
    throw new ApiError(400, 'invalid_request', 'uploadId and fileId are required.');
  }

  const upload = await client.items.get(UPLOADS_COLLECTION, uploadId);
  const ownerId = typeof upload?.userId === 'string' ? upload.userId : upload?.userId?._id;
  if (!upload || ownerId !== userId) {
    throw new ApiError(404, 'upload_not_found', 'The upload was not found for this user.');
  }
  const expiry = new Date(upload.expiresAt).getTime();
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new ApiError(410, 'upload_expired', 'The upload has expired.');
  }

  if (upload.status === 'ready') {
    if (upload.fileId !== fileId && upload.fileId !== cloudinaryFileId(fileId)) {
      throw new ApiError(409, 'upload_conflict', 'This upload has already been completed.');
    }
    return {
      uploadId,
      fileId,
      imageUrl: upload.fileUrl,
      sizeInBytes: upload.sizeInBytes,
      status: 'ready',
    };
  }
  if (upload.status === 'uploaded') {
    const publicId = getCloudinaryPublicId(upload.fileId);
    if (
      !publicId
      || publicId !== fileId
      || !isCloudinaryImageUrl(upload.fileUrl)
      || upload.sizeInBytes < 1
      || upload.sizeInBytes > MAX_IMAGE_BYTES
    ) {
      throw new ApiError(400, 'invalid_upload', 'The uploaded Cloudinary image is invalid.');
    }

    const updated = await client.items.update(UPLOADS_COLLECTION, {
      _id: uploadId,
      userId,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      sizeInBytes: upload.sizeInBytes,
      quotaExpiresAt: upload.quotaExpiresAt,
      status: 'ready',
      fileId: upload.fileId,
      fileUrl: upload.fileUrl,
      expiresAt: new Date(Date.now() + UNATTACHED_UPLOAD_RETENTION_MS),
    });
    if (!updated) {
      throw new ApiError(500, 'internal_error', 'Wix could not save the verified upload.');
    }
    return {
      uploadId,
      fileId,
      imageUrl: upload.fileUrl,
      sizeInBytes: upload.sizeInBytes,
      status: 'ready',
    };
  }
  if (upload.status !== 'pending') {
    throw new ApiError(409, 'upload_unavailable', 'This upload cannot be completed.');
  }
  if (getCloudinaryPublicId(upload.fileId)) {
    throw new ApiError(409, 'upload_not_ready', 'Cloudinary has not finished receiving the image.');
  }

  let descriptor;
  try {
    descriptor = await client.files.getFileDescriptor(fileId);
  } catch (error) {
    const status = error?.status ?? error?.statusCode ?? error?.response?.status;
    const code = error?.code ?? error?.details?.applicationError?.code;
    if (status === 404 || ['NOT_FOUND', 'FILE_NOT_FOUND'].includes(code)) {
      throw new ApiError(409, 'upload_not_ready', 'Wix has not made the uploaded image available yet.');
    }
    throw error;
  }

  if (descriptor.operationStatus === 'FAILED') {
    throw new ApiError(400, 'upload_failed', 'Wix could not process the uploaded image.');
  }
  if (descriptor.operationStatus !== 'READY') {
    throw new ApiError(409, 'upload_not_ready', 'Wix has not finished processing the uploaded image.');
  }
  if (
    descriptor._id !== fileId
    || descriptor.displayName !== upload.fileName
    || descriptor.mediaType !== 'IMAGE'
    || descriptor.private !== false
    || Number(descriptor.sizeInBytes) !== upload.sizeInBytes
    || !Number.isInteger(Number(descriptor.sizeInBytes))
    || Number(descriptor.sizeInBytes) < 1
    || Number(descriptor.sizeInBytes) > MAX_IMAGE_BYTES
    || typeof descriptor.url !== 'string'
    || !getMediaFileId(descriptor.url)
  ) {
    throw new ApiError(400, 'invalid_upload', 'The uploaded file does not match the authorized image upload.');
  }

  const updated = await client.items.update(UPLOADS_COLLECTION, {
    _id: uploadId,
    userId,
    fileName: upload.fileName,
    mimeType: upload.mimeType,
    sizeInBytes: upload.sizeInBytes,
    quotaExpiresAt: upload.quotaExpiresAt,
    status: 'ready',
    fileId,
    fileUrl: descriptor.url,
    expiresAt: new Date(Date.now() + UNATTACHED_UPLOAD_RETENTION_MS),
  });
  if (!updated) {
    throw new ApiError(500, 'internal_error', 'Wix could not save the verified upload.');
  }

  return {
    uploadId,
    fileId,
    imageUrl: descriptor.url,
    sizeInBytes: upload.sizeInBytes,
    status: 'ready',
  };
}

export async function assertOwnedImages(client, userId, images, existingImages = []) {
  const existingSources = new Set(existingImages.map(getImageSource));
  const checkedFileIds = new Set();
  const uploadRecords = [];

  for (const image of images) {
    const source = getImageSource(image);
    if (existingSources.has(source)) {
      continue;
    }

    const isCloudinary = isCloudinaryImageUrl(source);
    const fileId = isCloudinary ? null : getMediaFileId(source);
    if (!isCloudinary && !fileId) {
      throw new ApiError(403, 'image_not_owned', 'One or more images are not available to this user.');
    }
    const checkedReference = isCloudinary ? source : fileId;
    if (checkedFileIds.has(checkedReference)) {
      continue;
    }

    let query = client.items.query(UPLOADS_COLLECTION).eq('userId', userId).eq('status', 'ready');
    query = isCloudinary ? query.eq('fileUrl', source) : query.eq('fileId', fileId);
    const result = await query.limit(1).find({ consistentRead: true });
    const upload = result.items?.[0];
    if (
      !upload
      || !Number.isInteger(upload.sizeInBytes)
      || upload.sizeInBytes < 1
      || upload.sizeInBytes > MAX_IMAGE_BYTES
    ) {
      throw new ApiError(403, 'image_not_owned', 'One or more images are not available to this user.');
    }
    const expiry = new Date(upload.expiresAt).getTime();
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      throw new ApiError(403, 'image_not_owned', 'One or more images are not available to this user.');
    }

    checkedFileIds.add(checkedReference);
    uploadRecords.push(upload);
  }

  const expiresAt = new Date(Date.now() + UNATTACHED_UPLOAD_RETENTION_MS);
  const updatedRecords = await Promise.all(uploadRecords.map((upload) => client.items.update(UPLOADS_COLLECTION, {
    _id: upload._id,
    userId: upload.userId,
    fileName: upload.fileName,
    mimeType: upload.mimeType,
    sizeInBytes: upload.sizeInBytes,
    quotaExpiresAt: upload.quotaExpiresAt,
    status: 'ready',
    fileId: upload.fileId,
    fileUrl: upload.fileUrl,
    expiresAt,
  })));
  if (updatedRecords.some((record) => !record)) {
    throw new Error('Wix could not extend the image ownership records.');
  }
}

export function validateImageUploadInput({ fileName, mimeType, sizeInBytes }) {
  if (
    typeof fileName !== 'string'
    || fileName.trim() === ''
    || fileName.length > 255
    || /[\\/\u0000-\u001f]/.test(fileName)
  ) {
    throw new ApiError(400, 'invalid_request', 'fileName must be a plain image file name.');
  }

  const extension = extname(fileName).toLowerCase();
  if (!MIME_TYPES[extension] || MIME_TYPES[extension] !== mimeType) {
    throw new ApiError(400, 'invalid_request', 'fileName and mimeType must identify a supported image format.');
  }
  if (!Number.isInteger(sizeInBytes) || sizeInBytes < 1 || sizeInBytes > MAX_IMAGE_BYTES) {
    throw new ApiError(400, 'invalid_request', 'sizeInBytes must be between 1 byte and 2 MiB.');
  }
}
