import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import './wix-admin.mjs';
import {
  assertCloudinaryConfigured,
  deleteCloudinaryImage,
  uploadCloudinaryImage,
} from './cloudinary-client.mjs';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, checksum]);
}

function createTestPng() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  const imageData = Buffer.from([0, 0, 150, 100, 255]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(imageData)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main() {
  assertCloudinaryConfigured();
  const bytes = createTestPng();
  const publicId = `ormara-validation/${randomUUID()}`;
  let uploadAttempted = false;
  try {
    uploadAttempted = true;
    const uploaded = await uploadCloudinaryImage({ bytes, publicId });
    const response = await fetch(uploaded.secureUrl);
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')) {
      throw new Error('Cloudinary did not serve the uploaded image.');
    }
    const servedBytes = Buffer.from(await response.arrayBuffer());
    if (
      servedBytes.length === 0
      || !servedBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      throw new Error('Cloudinary returned invalid image content.');
    }
  } finally {
    if (uploadAttempted) {
      await deleteCloudinaryImage(publicId);
    }
  }

  console.log('Cloudinary live upload and HTTPS image verification passed; the temporary test asset was removed.');
}

main().catch(() => {
  console.error('Cloudinary live test failed; details withheld.');
  process.exitCode = 1;
});
