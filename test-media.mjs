import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_IMAGE_BYTES } from './uploads.mjs';
import { createWixAdminClient } from './wix-admin.mjs';

const MAX_UPLOAD_BYTES = MAX_IMAGE_BYTES;
const STATUS_CHECK_ATTEMPTS = 30;
const STATUS_CHECK_INTERVAL_MS = 2000;

const IMAGE_FORMATS = {
  '.bmp': {
    mimeType: 'image/bmp',
    matches: (bytes) => bytes.subarray(0, 2).toString('ascii') === 'BM',
  },
  '.gif': {
    mimeType: 'image/gif',
    matches: (bytes) => ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
  },
  '.jfif': {
    mimeType: 'image/jpeg',
    matches: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  '.jpeg': {
    mimeType: 'image/jpeg',
    matches: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  '.jpg': {
    mimeType: 'image/jpeg',
    matches: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  '.png': {
    mimeType: 'image/png',
    matches: (bytes) => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  '.tif': {
    mimeType: 'image/tiff',
    matches: (bytes) => (
      bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]))
      || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))
    ),
  },
  '.tiff': {
    mimeType: 'image/tiff',
    matches: (bytes) => (
      bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]))
      || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))
    ),
  },
  '.webp': {
    mimeType: 'image/webp',
    matches: (bytes) => (
      bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    ),
  },
};

function getImageMimeType(imagePath, bytes) {
  const extension = extname(imagePath).toLowerCase();
  const format = IMAGE_FORMATS[extension];

  if (!format) {
    throw new Error('Unsupported image extension. Use JPEG, PNG, GIF, WebP, BMP, or TIFF.');
  }

  if (!format.matches(bytes)) {
    throw new Error(`Image contents do not match the ${extension} extension.`);
  }

  return format.mimeType;
}

function wait(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

export async function loadImage(imagePath) {
  const absolutePath = resolve(imagePath);
  let fileInfo;

  try {
    fileInfo = await stat(absolutePath);
  } catch {
    throw new Error('The image path could not be read.');
  }

  if (!fileInfo.isFile()) {
    throw new Error('The supplied image path is not a file.');
  }

  if (fileInfo.size === 0) {
    throw new Error('The image file is empty.');
  }

  if (fileInfo.size > MAX_UPLOAD_BYTES) {
    throw new Error('This test supports images up to 2 MiB; use a smaller image.');
  }

  let bytes;
  try {
    bytes = await readFile(absolutePath);
  } catch {
    throw new Error('The image file could not be read.');
  }

  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new Error('This test supports images up to 2 MiB; use a smaller image.');
  }

  return {
    absolutePath,
    bytes,
    mimeType: getImageMimeType(absolutePath, bytes),
  };
}

async function getReadyFile(client, fileId, delay = wait) {
  let descriptor;

  for (let attempt = 0; attempt < STATUS_CHECK_ATTEMPTS; attempt += 1) {
    try {
      descriptor = await client.files.getFileDescriptor(fileId);
    } catch {
      descriptor = undefined;
    }

    if (descriptor?.operationStatus === 'READY' || descriptor?.operationStatus === 'FAILED') {
      return descriptor;
    }

    if (attempt + 1 < STATUS_CHECK_ATTEMPTS) {
      await delay(STATUS_CHECK_INTERVAL_MS);
    }
  }

  return descriptor;
}

export async function testMediaUpload(imagePath, options = {}) {
  const { absolutePath, bytes, mimeType } = await loadImage(imagePath);
  const client = options.client ?? createWixAdminClient();
  const fetchImpl = options.fetchImpl ?? fetch;
  const delay = options.delay ?? wait;
  let uploadUrl;

  try {
    const result = await client.files.generateFileUploadUrl(mimeType, {
      fileName: basename(absolutePath),
      sizeInBytes: String(bytes.length),
      private: false,
    });
    uploadUrl = result.uploadUrl;
  } catch {
    throw new Error('Could not generate a Wix upload URL; check Media Manager API permissions and site quota.');
  }

  if (typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
    throw new Error('Wix did not return an upload URL.');
  }

  let uploadResponse;
  try {
    uploadResponse = await fetchImpl(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: bytes,
    });
  } catch {
    throw new Error('The Wix upload request failed; signed URL details are omitted.');
  }

  if (!uploadResponse.ok) {
    throw new Error(`The Wix upload request failed with HTTP ${uploadResponse.status}.`);
  }

  let uploadResult;
  try {
    uploadResult = await uploadResponse.json();
  } catch {
    throw new Error('Wix upload response was not valid JSON.');
  }

  const fileId = uploadResult?.file?.id;
  if (typeof fileId !== 'string' || fileId.length === 0) {
    throw new Error('Wix upload response did not contain a file ID.');
  }

  const descriptor = await getReadyFile(client, fileId, delay);
  const uploadStatus = descriptor?.operationStatus ?? 'UNKNOWN';

  console.log(`File ID: ${fileId}`);
  console.log(`Image URL: ${descriptor?.url ?? 'unavailable'}`);
  console.log(`File size: ${descriptor?.sizeInBytes ?? bytes.length} bytes`);
  console.log(`Upload status: ${uploadStatus}`);

  if (uploadStatus !== 'READY') {
    throw new Error(
      uploadStatus === 'FAILED'
        ? 'Wix reports that image processing failed.'
        : 'Could not verify that the image became ready before the status-check timeout.',
    );
  }

  if (!descriptor.url) {
    throw new Error('Wix marked the image ready but did not return its image URL.');
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    throw new Error('Usage: npm run test:media -- <path-to-image>');
  }

  await testMediaUpload(args[0]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error
      ? error.message
      : 'Unexpected error; details omitted.';
    console.error(`Media test failed: ${message}`);
    process.exitCode = 1;
  });
}
