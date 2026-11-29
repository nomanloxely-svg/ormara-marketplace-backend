import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { enforceAuthRateLimit } from './auth-rate-limit.mjs';
import { apiHandler, readJsonBody } from './api-utils.mjs';
import { cleanupExpiredData } from './data-maintenance.mjs';
import { createImageUploadHandler } from './routes/media/upload.mjs';
import { createUploadUrlHandler } from './routes/media/upload-url.mjs';
import {
  completeImageUpload,
  createImageUpload,
  MAX_IMAGE_BYTES,
  validateImageUploadInput,
} from './uploads.mjs';

function createMemoryClient() {
  const collections = new Map();
  const getCollection = (name) => {
    if (!collections.has(name)) {
      collections.set(name, []);
    }
    return collections.get(name);
  };

  const client = {
    items: {
      async get(collection, id) {
        return getCollection(collection).find((item) => item._id === id) ?? null;
      },
      async insert(collection, item) {
        const records = getCollection(collection);
        const id = item._id ?? `item-${records.length + 1}`;
        if (records.some((record) => record._id === id)) {
          throw new Error('Duplicate Wix item ID.');
        }
        const saved = {
          ...item,
          _id: id,
          _createdDate: new Date(),
          _updatedDate: new Date(),
        };
        records.push(saved);
        return saved;
      },
      async update(collection, item) {
        const records = getCollection(collection);
        const index = records.findIndex((record) => record._id === item._id);
        if (index < 0) {
          return null;
        }
        records[index] = { ...records[index], ...item, _updatedDate: new Date() };
        return records[index];
      },
      async remove(collection, id) {
        const records = getCollection(collection);
        const index = records.findIndex((record) => record._id === id);
        return index < 0 ? null : records.splice(index, 1)[0];
      },
      async bulkRemove(collection, ids) {
        if (ids.length === 0) {
          throw new Error('WDE0080: dataItemIds must not be empty.');
        }
        let removed = 0;
        for (const id of ids) {
          if (await client.items.remove(collection, id)) {
            removed += 1;
          }
        }
        return { errors: [], removed, removedItemIds: ids };
      },
      query(collection) {
        const filters = [];
        let limit = Infinity;
        let sortField;
        let sortDirection = 1;
        const query = {
          eq(field, value) {
            filters.push((item) => item[field] === value);
            return query;
          },
          gt(field, value) {
            filters.push((item) => new Date(item[field]).getTime() > new Date(value).getTime());
            return query;
          },
          lt(field, value) {
            filters.push((item) => new Date(item[field]).getTime() < new Date(value).getTime());
            return query;
          },
          limit(value) {
            limit = value;
            return query;
          },
          ascending(field) {
            sortField = field;
            sortDirection = 1;
            return query;
          },
          descending(field) {
            sortField = field;
            sortDirection = -1;
            return query;
          },
          fields() {
            return query;
          },
          async find() {
            let items = getCollection(collection).filter((item) => filters.every((filter) => filter(item)));
            if (sortField) {
              items = [...items].sort((left, right) => (
                new Date(left[sortField]).getTime() - new Date(right[sortField]).getTime()
              ) * sortDirection);
            }
            return { items: items.slice(0, limit), hasNext: () => false };
          },
        };
        return query;
      },
    },
    files: {
      async generateFileUploadUrl(mimeType, options) {
        return { uploadUrl: `https://upload.invalid/${encodeURIComponent(options.fileName)}?type=${mimeType}` };
      },
      async getFileDescriptor(fileId) {
        const upload = getCollection('UserUploads').find((item) => item.fileId === fileId);
        return {
          _id: fileId,
          displayName: upload.fileName,
          mediaType: 'IMAGE',
          operationStatus: 'READY',
          private: false,
          sizeInBytes: String(upload.sizeInBytes),
          url: `https://static.wixstatic.com/media/${fileId}/image.jpg`,
        };
      },
      async searchFiles() {
        return { files: [] };
      },
      async bulkDeleteFiles(fileIds, options) {
        assert.deepEqual(options, { permanent: true });
        client.deletedFiles.push(...fileIds);
      },
    },
    deletedFiles: [],
  };

  return { client, getCollection };
}

async function testConcurrentAuthLimit() {
  const { client, getCollection } = createMemoryClient();
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => (
    enforceAuthRateLimit({
      client,
      kind: 'login',
      email: 'user@example.test',
      ipAddress: '127.0.0.1',
    })
  )));

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 5);
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(rejected.length, 7);
  assert.ok(rejected.every((result) => result.reason.status === 429));
  assert.equal(getCollection('AuthRateLimits').length, 10);
}

async function testConcurrentUploadQuota() {
  const { client, getCollection } = createMemoryClient();
  const results = await Promise.allSettled(Array.from({ length: 15 }, () => (
    createImageUpload({
      client,
      userId: 'user-1',
      mimeType: 'image/jpeg',
      sizeInBytes: 1024,
      apiBaseUrl: 'https://api.example.test/api',
    })
  )));

  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 10);
  assert.equal(rejected.length, 5);
  assert.ok(rejected.every((result) => result.reason.status === 429));
  assert.equal(getCollection('UserUploads').length, 10);

  const upload = fulfilled[0].value;
  const uploadRecord = await client.items.get('UserUploads', upload.uploadId);
  uploadRecord.fileId = 'media_test';
  await client.items.update('UserUploads', uploadRecord);
  const completed = await completeImageUpload({
    client,
    userId: 'user-1',
    uploadId: upload.uploadId,
    fileId: 'media_test',
  });
  assert.equal(completed.status, 'ready');
  await assert.rejects(
    completeImageUpload({
      client,
      userId: 'another-user',
      uploadId: upload.uploadId,
      fileId: 'media_test',
    }),
    (error) => error.status === 404,
  );
}

async function testCloudinaryUploadTicketFlow() {
  const { client, getCollection } = createMemoryClient();
  const ticket = await createImageUpload({
    client,
    userId: 'user-1',
    mimeType: 'image/jpeg',
    sizeInBytes: 5,
    apiBaseUrl: 'https://api.example.test/api',
  });
  assert.equal(ticket.uploadUrl, 'https://api.example.test/api/media/upload');
  assert.equal(ticket.method, 'PUT');
  const publicId = `ormara_uploads/${ticket.uploadId}`;
  const secureUrl = `https://res.cloudinary.com/test-cloud/image/upload/v1/${publicId}.jpg`;
  const handler = createImageUploadHandler({
    createClient: () => client,
    uploadImage: async ({ bytes, publicId: requestedId }) => ({
      publicId: requestedId,
      secureUrl,
      sizeInBytes: bytes.length,
    }),
    deleteImage: async () => {},
    getAppConfig: async () => ({ appEnabled: true, message: '' }),
  });
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  };
  const invalidResponse = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  };
  await handler({
    method: 'PUT',
    url: '/api/media/upload',
    headers: {
      'content-type': 'image/jpeg',
      'content-length': '5',
      'x-upload-id': ticket.headers['X-Upload-Id'],
      'x-upload-expires-at': ticket.headers['X-Upload-Expires-At'],
      'x-upload-signature': '0'.repeat(64),
    },
    body: Buffer.alloc(0),
  }, invalidResponse);
  assert.equal(invalidResponse.statusCode, 401);

  const uploadRequest = Readable.from([Buffer.from([1, 2, 3, 4, 5])]);
  Object.assign(uploadRequest, {
    method: 'PUT',
    url: '/api/media/upload',
    headers: {
      'content-type': 'image/jpeg',
      'content-length': '5',
      'x-upload-id': ticket.headers['X-Upload-Id'],
      'x-upload-expires-at': ticket.headers['X-Upload-Expires-At'],
      'x-upload-signature': ticket.headers['X-Upload-Signature'],
    },
  });
  await handler(uploadRequest, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.data.file, { id: publicId });
  assert.equal(getCollection('UserUploads')[0].status, 'uploaded');
  assert.equal(getCollection('UserUploads')[0].fileUrl, secureUrl);
  const retryResponse = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  };
  await handler({
    method: 'PUT',
    url: '/api/media/upload',
    headers: {
      'x-upload-id': ticket.headers['X-Upload-Id'],
      'x-upload-expires-at': ticket.headers['X-Upload-Expires-At'],
      'x-upload-signature': ticket.headers['X-Upload-Signature'],
    },
    body: Buffer.alloc(0),
  }, retryResponse);
  assert.equal(retryResponse.statusCode, 200);
  assert.deepEqual(retryResponse.body.data.file, { id: publicId });

  const completed = await completeImageUpload({
    client,
    userId: 'user-1',
    uploadId: ticket.uploadId,
    fileId: publicId,
  });
  assert.equal(completed.status, 'ready');
  assert.equal(getCollection('UserUploads')[0].status, 'ready');
}

async function testScheduledCleanup() {
  const { client, getCollection } = createMemoryClient();
  const now = Date.now();
  getCollection('Sessions').push(
    { _id: 'expired-session', expiresAt: new Date(now - 1000) },
    { _id: 'active-session', expiresAt: new Date(now + 1000) },
  );
  getCollection('AuthRateLimits').push({
    _id: 'expired-limit',
    expiresAt: new Date(now - 1000),
  });
  getCollection('UserUploads').push(
    {
      _id: 'expired-pending',
      fileName: 'missing.jpg',
      status: 'pending',
      expiresAt: new Date(now - 1000),
      quotaExpiresAt: new Date(now - 1000),
    },
    {
      _id: 'attached-upload',
      userId: 'user-1',
      fileName: 'attached.jpg',
      fileId: 'media_attached',
      fileUrl: 'https://static.wixstatic.com/media/media_attached/attached.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: 1024,
      status: 'ready',
      quotaExpiresAt: new Date(now - 1000),
      expiresAt: new Date(now - 1000),
    },
    {
      _id: 'abandoned-upload',
      userId: 'user-1',
      fileName: 'abandoned.jpg',
      fileId: 'media_abandoned',
      fileUrl: 'https://static.wixstatic.com/media/media_abandoned/abandoned.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: 1024,
      status: 'ready',
      quotaExpiresAt: new Date(now - 1000),
      expiresAt: new Date(now - 1000),
    },
    {
      _id: 'attached-cloudinary-upload',
      userId: 'user-1',
      fileName: 'attached-cloudinary.jpg',
      fileId: 'cloudinary:ormara_uploads/attached',
      fileUrl: 'https://res.cloudinary.com/test-cloud/image/upload/v1/ormara_uploads/attached.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: 1024,
      status: 'ready',
      quotaExpiresAt: new Date(now - 1000),
      expiresAt: new Date(now - 1000),
    },
    {
      _id: 'abandoned-cloudinary-upload',
      userId: 'user-1',
      fileName: 'abandoned-cloudinary.jpg',
      fileId: 'cloudinary:ormara_uploads/abandoned',
      fileUrl: 'https://res.cloudinary.com/test-cloud/image/upload/v1/ormara_uploads/abandoned.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: 1024,
      status: 'ready',
      quotaExpiresAt: new Date(now - 1000),
      expiresAt: new Date(now - 1000),
    },
  );
  getCollection('Listings').push({
    _id: 'listing-1',
    images: ['wix:image://v1/media_attached/attached.jpg'],
    imageUrls: JSON.stringify([
      'wix:image://v1/media_attached/attached.jpg',
      'https://res.cloudinary.com/test-cloud/image/upload/v1/ormara_uploads/attached.jpg',
    ]),
  });

  const deletedCloudinaryIds = [];
  const summary = await cleanupExpiredData(client, now, {
    deleteCloudinary: async (publicId) => deletedCloudinaryIds.push(publicId),
  });
  assert.equal(summary.expiredSessionsRemoved, 1);
  assert.equal(summary.expiredRateLimitsRemoved, 1);
  assert.equal(summary.uploadRecordsRemoved, 3);
  assert.equal(summary.abandonedFilesDeleted, 2);
  assert.equal(summary.referencedFilesRetained, 2);
  assert.deepEqual(client.deletedFiles, ['media_abandoned']);
  assert.deepEqual(deletedCloudinaryIds, ['ormara_uploads/abandoned']);
  assert.equal(getCollection('Sessions').length, 1);
  assert.equal(getCollection('UserUploads').length, 2);
  assert.ok(getCollection('UserUploads').every(
    (upload) => new Date(upload.expiresAt).getTime() > now,
  ));
}

async function testCronAuthorization() {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'local-cron-test-secret';
  const uploadUrlHandler = createUploadUrlHandler({
    getAppConfig: async () => ({ appEnabled: true, message: '' }),
  });
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
    },
  };

  try {
    await uploadUrlHandler({
      method: 'GET',
      headers: { authorization: 'Bearer invalid' },
      url: '/api/media/upload-url',
    }, response);
    assert.equal(response.statusCode, 401);
    assert.equal(JSON.parse(response.body).error.code, 'unauthorized');
  } finally {
    if (previousSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = previousSecret;
    }
  }
}

async function testSafeDiagnosticLogging() {
  const previousApiKey = process.env.WIX_API_KEY;
  const previousConsoleError = console.error;
  process.env.WIX_API_KEY = 'diagnostic-api-key';
  const logged = [];
  console.error = (...values) => logged.push(values.map((value) => (
    typeof value === 'string' ? value : JSON.stringify(value)
  )).join(' '));
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
    },
  };
  const handler = apiHandler(['POST'], async (request) => {
    const body = await readJsonBody(request);
    throw new Error(
      `Wix rejected ${body.email} password=${body.password} token=${body.token} key=${process.env.WIX_API_KEY}`,
    );
  });

  try {
    await handler({
      method: 'POST',
      headers: {
        authorization: 'Bearer diagnostic-session-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email: 'diagnostic@example.invalid',
        password: 'diagnostic-password',
        token: 'diagnostic-body-token',
      }),
    }, response);
    const log = logged.join('\n');
    assert.match(log, /Wix rejected/);
    for (const secret of [
      'diagnostic-api-key',
      'diagnostic-session-token',
      'diagnostic@example.invalid',
      'diagnostic-password',
      'diagnostic-body-token',
    ]) {
      assert.equal(log.includes(secret), false);
    }
    assert.equal(response.statusCode, 500);
  } finally {
    console.error = previousConsoleError;
    if (previousApiKey === undefined) {
      delete process.env.WIX_API_KEY;
    } else {
      process.env.WIX_API_KEY = previousApiKey;
    }
  }
}

async function main() {
  const previousSecret = process.env.AUTH_RATE_LIMIT_SECRET;
  const previousApiKey = process.env.WIX_API_KEY;
  const previousCloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const previousCloudKey = process.env.CLOUDINARY_API_KEY;
  const previousCloudSecret = process.env.CLOUDINARY_API_SECRET;
  process.env.AUTH_RATE_LIMIT_SECRET = 'local-test-only-secret';
  process.env.WIX_API_KEY = 'local-test-only-secret';
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  process.env.CLOUDINARY_API_KEY = 'local-test-key';
  process.env.CLOUDINARY_API_SECRET = 'local-test-secret';

  try {
    validateImageUploadInput({
      fileName: 'large.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: MAX_IMAGE_BYTES,
    });
    assert.throws(
      () => validateImageUploadInput({
        fileName: 'too-large.jpg',
        mimeType: 'image/jpeg',
        sizeInBytes: MAX_IMAGE_BYTES + 1,
      }),
      /2 MiB/,
    );
    await testConcurrentAuthLimit();
    await testConcurrentUploadQuota();
    await testCloudinaryUploadTicketFlow();
    await testScheduledCleanup();
    await testCronAuthorization();
    await testSafeDiagnosticLogging();
    console.log('Hardening checks passed (in-memory; no Wix requests made).');
  } finally {
    if (previousSecret === undefined) {
      delete process.env.AUTH_RATE_LIMIT_SECRET;
    } else {
      process.env.AUTH_RATE_LIMIT_SECRET = previousSecret;
    }
    if (previousApiKey === undefined) {
      delete process.env.WIX_API_KEY;
    } else {
      process.env.WIX_API_KEY = previousApiKey;
    }
    if (previousCloudName === undefined) {
      delete process.env.CLOUDINARY_CLOUD_NAME;
    } else {
      process.env.CLOUDINARY_CLOUD_NAME = previousCloudName;
    }
    if (previousCloudKey === undefined) {
      delete process.env.CLOUDINARY_API_KEY;
    } else {
      process.env.CLOUDINARY_API_KEY = previousCloudKey;
    }
    if (previousCloudSecret === undefined) {
      delete process.env.CLOUDINARY_API_SECRET;
    } else {
      process.env.CLOUDINARY_API_SECRET = previousCloudSecret;
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
  console.error(`Hardening checks failed: ${message}`);
  process.exitCode = 1;
});
