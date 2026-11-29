import cloudinaryPackage from 'cloudinary';
import { ApiError } from './api-utils.mjs';

const cloudinary = cloudinaryPackage.v2;
const FILE_ID_PREFIX = 'cloudinary:';

export function assertCloudinaryConfigured() {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    throw new ApiError(
      503,
      'media_upload_unavailable',
      'Cloudinary image uploads are not configured.',
    );
  }
}

function getCloudinaryClient() {
  assertCloudinaryConfigured();
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  return cloudinary;
}

export function isCloudinaryImageUrl(source) {
  if (typeof source !== 'string') {
    return false;
  }

  try {
    const url = new URL(source);
    const segments = url.pathname.split('/').filter(Boolean);
    return url.protocol === 'https:'
      && url.hostname === 'res.cloudinary.com'
      && segments.length >= 4
      && segments[1] === 'image'
      && segments[2] === 'upload';
  } catch {
    return false;
  }
}

export function cloudinaryFileId(publicId) {
  if (typeof publicId !== 'string' || publicId.trim() === '') {
    throw new Error('Cloudinary returned an invalid image identifier.');
  }
  return `${FILE_ID_PREFIX}${publicId}`;
}

export function getCloudinaryPublicId(fileId) {
  return typeof fileId === 'string'
    && fileId.startsWith(FILE_ID_PREFIX)
    && fileId.length > FILE_ID_PREFIX.length
    ? fileId.slice(FILE_ID_PREFIX.length)
    : null;
}

export async function uploadCloudinaryImage({ bytes, publicId }) {
  const client = getCloudinaryClient();
  return new Promise((resolve, reject) => {
    const upload = client.uploader.upload_stream({
      public_id: publicId,
      resource_type: 'image',
      overwrite: false,
      unique_filename: false,
      use_filename: false,
    }, (error, result) => {
      if (error) {
        reject(error);
        return;
      }

      if (
        result?.resource_type !== 'image'
        || result.public_id !== publicId
        || result.bytes !== bytes.length
        || !isCloudinaryImageUrl(result.secure_url)
      ) {
        reject(new Error('Cloudinary returned invalid image upload metadata.'));
        return;
      }

      resolve({
        publicId: result.public_id,
        secureUrl: result.secure_url,
        sizeInBytes: result.bytes,
      });
    });

    upload.end(bytes);
  });
}

export async function deleteCloudinaryImage(publicId) {
  const client = getCloudinaryClient();
  const result = await client.uploader.destroy(publicId, {
    resource_type: 'image',
    type: 'upload',
    invalidate: true,
  });
  if (!['ok', 'not found'].includes(result?.result)) {
    throw new Error('Cloudinary could not remove an expired image.');
  }
}
