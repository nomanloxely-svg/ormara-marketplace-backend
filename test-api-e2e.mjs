import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { extname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { loadImage } from './test-media.mjs';
import { createWixAdminClient } from './wix-admin.mjs';
import { logoutUserSession } from './user-sessions.mjs';
import { MAX_IMAGE_BYTES } from './uploads.mjs';

function usage() {
  return 'Usage: npm run test:api:e2e -- [--apply] [--base-url <url>] <path-to-test-image>\n'
    + 'Use --base-url or API_BASE_URL to override http://127.0.0.1:3000/api.';
}

function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') {
    return { help: true };
  }

  let apply = false;
  let imagePath;
  let baseUrl;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--base-url') {
      const value = args[index + 1];
      if (!value || value.startsWith('--') || baseUrl !== undefined) {
        throw new Error(usage());
      }
      baseUrl = value;
      index += 1;
    } else if (arg.startsWith('--base-url=')) {
      if (baseUrl !== undefined || arg.length === '--base-url='.length) {
        throw new Error(usage());
      }
      baseUrl = arg.slice('--base-url='.length);
    } else if (arg.startsWith('--') || imagePath !== undefined) {
      throw new Error(usage());
    } else {
      imagePath = arg;
    }
  }

  if (!imagePath) {
    throw new Error(usage());
  }
  return { apply, baseUrl, imagePath };
}

function normalizeApiBaseUrl(value) {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('The API base URL must use HTTP or HTTPS.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('The API base URL must not include credentials, a query, or a fragment.');
  }

  const path = parsed.pathname.replace(/\/+$/, '');
  if (!path) {
    parsed.pathname = '/api';
  } else if (!path.endsWith('/api')) {
    parsed.pathname = `${path}/api`;
  }

  return parsed.href;
}

function promptLine(question) {
  const readline = createInterface({ input: stdin, output: stdout });
  return readline.question(question).finally(() => readline.close());
}

function promptPassword() {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Password input requires an interactive terminal.');
  }

  return new Promise((resolvePassword, reject) => {
    const decoder = new StringDecoder('utf8');
    let password = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const character of decoder.write(chunk)) {
        if (character === '\u0003' || character === '\u0004') {
          cleanup();
          stdout.write('\n');
          reject(new Error('Password input cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          cleanup();
          stdout.write('\n');
          resolvePassword(password);
          return;
        }
        if (character === '\b' || character === '\u007f') {
          password = Array.from(password).slice(0, -1).join('');
        } else if (character.codePointAt(0) >= 0x20) {
          password += character;
        }
      }
    };

    stdout.write('Password (input hidden): ');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

function apiUrl(baseUrl, path) {
  return new URL(path, `${baseUrl.replace(/\/+$/, '')}/`);
}

async function apiRequest(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(apiUrl(baseUrl, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`${method} ${path} returned an invalid JSON response.`);
  }
  if (!response.ok || payload?.ok !== true) {
    const code = typeof payload?.error?.code === 'string' ? ` (${payload.error.code})` : '';
    throw new Error(`${method} ${path} failed with HTTP ${response.status}${code}.`);
  }
  return payload.data;
}

async function expectStatus(baseUrl, path, expectedStatus, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(apiUrl(baseUrl, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await response.arrayBuffer();
  assert.equal(response.status, expectedStatus, `${method} ${path} should return HTTP ${expectedStatus}`);
}

function getReferenceId(reference) {
  if (typeof reference === 'string') {
    return reference;
  }
  if (reference && typeof reference === 'object') {
    return reference._id ?? reference.id ?? null;
  }
  return null;
}

async function cleanupListing({
  baseUrl,
  adminClient,
  token,
  userId,
  listingId,
  testTitle,
}) {
  if (listingId && token) {
    try {
      await apiRequest(baseUrl, `listings/${encodeURIComponent(listingId)}`, {
        method: 'DELETE',
        token,
      });
    } catch {
      const existing = await adminClient.items.get('Listings', listingId);
      if (existing && getReferenceId(existing.userId) === userId) {
        await adminClient.items.remove('Listings', listingId);
      }
    }
  }

  if (!userId || !testTitle) {
    return;
  }
  const result = await adminClient.items
    .query('Listings')
    .eq('title', testTitle)
    .limit(10)
    .find({ consistentRead: true });
  for (const listing of result.items ?? []) {
    if (getReferenceId(listing.userId) === userId) {
      await adminClient.items.remove('Listings', listing._id);
    }
  }
}

async function cleanupImage(adminClient, fileId, uploadId) {
  if (!fileId && !uploadId) {
    return;
  }

  const upload = uploadId ? await adminClient.items.get('UserUploads', uploadId) : null;
  let resolvedFileId = fileId ?? upload?.fileId;
  if (!resolvedFileId && typeof upload?.fileName === 'string') {
    const result = await adminClient.files.searchFiles({
      search: upload.fileName,
      mediaTypes: ['IMAGE'],
      private: false,
      rootFolder: 'MEDIA_ROOT',
    });
    const found = (result.files ?? []).find((file) => file.displayName === upload.fileName);
    resolvedFileId = found?._id;
  }

  if (resolvedFileId) {
    await adminClient.files.bulkDeleteFiles([resolvedFileId], { permanent: true });
    if (uploadId && upload) {
      await adminClient.items.remove('UserUploads', uploadId);
    }
  }
}

async function completeImageUpload(baseUrl, token, uploadId, fileId) {
  const attempts = 30;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await apiRequest(baseUrl, 'media/upload-url', {
        method: 'POST',
        token,
        body: { action: 'complete', uploadId, fileId },
      });
    } catch (error) {
      if (!error.message.includes('(upload_not_ready)') || attempt + 1 === attempts) {
        throw error;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 2000));
    }
  }
  throw new Error('The uploaded image did not become ready before the timeout.');
}

async function logoutAndVerify(baseUrl, token) {
  await apiRequest(baseUrl, 'auth/logout', { method: 'POST', token });
  await expectStatus(baseUrl, 'me', 401, { token });
}

async function runIntegrationTest({ baseUrl, image }) {
  const adminClient = createWixAdminClient();
  const testId = randomUUID();
  const fileName = `e2e-${testId}${extname(image.absolutePath).toLowerCase()}`;
  const testTitle = `Temporary API integration listing ${testId}`;
  let token;
  let userId;
  let uploadedFileId;
  let uploadId;
  let uploadAttempted = false;
  let listingId;
  let testError;
  const cleanupErrors = [];

  try {
    await expectStatus(baseUrl, 'me', 401);
    await expectStatus(baseUrl, 'listings', 401, {
      method: 'POST',
      body: {},
    });

    const email = (await promptLine('Email of an existing account: ')).trim().toLowerCase();
    let password = await promptPassword();
    let login;
    try {
      login = await apiRequest(baseUrl, 'auth/login', {
        method: 'POST',
        body: { email, password },
      });
    } finally {
      password = '';
    }
    assert.equal(typeof login?.token, 'string', 'login should return a bearer token');
    token = login.token;

    const user = await apiRequest(baseUrl, 'me', { token });
    assert.equal(user.email, email, 'current user should match the logged-in account');
    assert.equal(typeof user.id, 'string');
    assert.equal(Object.hasOwn(user, 'passwordHash'), false);
    assert.equal(Object.hasOwn(user, 'sessionHash'), false);
    userId = user.id;

    const [categories, cities, areas] = await Promise.all([
      apiRequest(baseUrl, 'categories'),
      apiRequest(baseUrl, 'cities'),
      apiRequest(baseUrl, 'areas'),
    ]);
    assert.ok(Array.isArray(categories) && categories.length > 0, 'active categories must exist');
    assert.ok(Array.isArray(cities) && cities.length > 0, 'active cities must exist');
    assert.ok(Array.isArray(areas) && areas.length > 0, 'active areas must exist');
    const location = cities
      .map((city) => ({ city, area: areas.find((area) => area.cityId === city.id) }))
      .find((entry) => entry.area);
    assert.ok(location, 'an active area linked to an active city must exist');

    const upload = await apiRequest(baseUrl, 'media/upload-url', {
      method: 'POST',
      token,
      body: {
        fileName,
        mimeType: image.mimeType,
        sizeInBytes: image.bytes.length,
      },
    });
    assert.equal(upload.method, 'PUT');
    assert.equal(typeof upload.uploadUrl, 'string');
    assert.equal(typeof upload.uploadId, 'string');
    uploadId = upload.uploadId;
    uploadAttempted = true;

    let uploadResponse;
    try {
      uploadResponse = await fetch(upload.uploadUrl, {
        method: 'PUT',
        headers: upload.headers,
        body: image.bytes,
      });
    } catch {
      throw new Error('The signed image upload request failed; URL details are omitted.');
    }
    let uploadResult;
    try {
      uploadResult = await uploadResponse.json();
    } catch {
      uploadResult = null;
    }
    uploadedFileId = uploadResult?.file?.id;
    assert.ok(uploadResponse.ok, `image upload should succeed (HTTP ${uploadResponse.status})`);
    assert.equal(typeof uploadedFileId, 'string', 'upload response should include a file ID');

    const verifiedUpload = await completeImageUpload(baseUrl, token, uploadId, uploadedFileId);
    const imageUrl = verifiedUpload.imageUrl;

    const created = await apiRequest(baseUrl, 'listings', {
      method: 'POST',
      token,
      body: {
        title: testTitle,
        description: 'Temporary listing created by the HTTP integration test.',
        price: 1,
        images: [imageUrl],
        categoryId: categories[0].id,
        cityId: location.city.id,
        areaId: location.area.id,
        contactNumber: user.phone || '0000000000',
      },
    });
    listingId = created.id;
    assert.equal(typeof listingId, 'string', 'listing creation should return an ID');
    assert.equal(created.status, 'pending');

    const retrieved = await apiRequest(baseUrl, `listings/${encodeURIComponent(listingId)}`, { token });
    assert.equal(retrieved.id, listingId, 'owner should retrieve their pending listing');
    assert.equal(retrieved.images.length, 1, 'listing should retain the uploaded image reference');
    await expectStatus(baseUrl, `listings/${encodeURIComponent(listingId)}`, 404);

    const updated = await apiRequest(baseUrl, `listings/${encodeURIComponent(listingId)}`, {
      method: 'PATCH',
      token,
      body: { description: 'Temporary listing updated by the HTTP integration test.' },
    });
    assert.equal(updated.description, 'Temporary listing updated by the HTTP integration test.');

    await apiRequest(baseUrl, `listings/${encodeURIComponent(listingId)}`, {
      method: 'DELETE',
      token,
    });
    listingId = undefined;
    await expectStatus(baseUrl, `listings/${encodeURIComponent(created.id)}`, 404, { token });

    await logoutAndVerify(baseUrl, token);
    token = undefined;
  } catch (error) {
    testError = error;
  } finally {
    let listingCleanupComplete = true;
    if (listingId || userId) {
      try {
        await cleanupListing({ baseUrl, adminClient, token, userId, listingId, testTitle });
      } catch {
        cleanupErrors.push('temporary listing cleanup failed');
        listingCleanupComplete = false;
      }
    }

    if (uploadAttempted) {
      if (listingCleanupComplete) {
        try {
          await cleanupImage(adminClient, uploadedFileId, uploadId);
        } catch {
          cleanupErrors.push('temporary image cleanup failed');
        }
      } else {
        cleanupErrors.push('temporary image retained because listing cleanup did not complete');
      }
    }

    if (token) {
      try {
        await logoutAndVerify(baseUrl, token);
      } catch {
        try {
          await logoutUserSession(token, { client: adminClient });
          await expectStatus(baseUrl, 'me', 401, { token });
        } catch {
          cleanupErrors.push('session logout or invalidation verification failed');
        }
      }
      token = undefined;
    }
  }

  if (testError || cleanupErrors.length > 0) {
    const details = [];
    if (testError) {
      details.push(`test failed: ${testError.message}`);
    }
    details.push(...cleanupErrors);
    throw new Error(details.join('; '));
  }
  console.log('HTTP API integration test passed: auth, catalogs, media upload, listing CRUD, and logout.');
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const baseUrl = normalizeApiBaseUrl(
    options.baseUrl ?? process.env.API_BASE_URL ?? 'http://127.0.0.1:3000/api',
  );
  const image = await loadImage(options.imagePath);
  if (image.bytes.length > MAX_IMAGE_BYTES) {
    throw new Error('The test image must be no larger than 2 MiB.');
  }
  if (!options.apply) {
    console.log(
      `DRY RUN: validated ${image.mimeType} image (${image.bytes.length} bytes); `
      + `no HTTP requests or remote writes were made. Add --apply to approve the integration test.`,
    );
    return;
  }

  await runIntegrationTest({ baseUrl, image });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`API integration test failed: ${message}`);
    process.exitCode = 1;
  });
}
