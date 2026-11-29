import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { stdin, stdout } from 'node:process';
import {
  createListing,
  deleteListing,
  getListingById,
  listListings,
  listListingsPage,
  listUserListingsPage,
  updateListing,
} from './listings.mjs';
import { createMineListingsHandler } from './routes/listings/mine.mjs';
import { createListingsHandler } from './routes/listings.mjs';
import { createAppConfigHandler } from './routes/app-config.mjs';
import { getAppConfig, DEFAULT_APP_CONFIG_MESSAGE } from './app-config.mjs';
import { serializeListing } from './api-serializers.mjs';
import { addListingTypeField } from './add-listing-type-field.mjs';
import { setupAppConfig } from './setup-app-config.mjs';
import { COLLECTIONS } from './setup-collections.mjs';
import { loginUser } from './user-auth.mjs';
import { createWixAdminClient } from './wix-admin.mjs';
import { createUserSession, logoutUserSession } from './user-sessions.mjs';
import { MAX_IMAGE_BYTES, validateImageUploadInput } from './uploads.mjs';

function promptLine(question) {
  const readline = createInterface({ input: stdin, output: stdout });
  return readline.question(question).finally(() => readline.close());
}

function promptPassword() {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Password input requires an interactive terminal.');
  }

  return new Promise((resolve, reject) => {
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
          resolve(password);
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

function getReferenceId(reference) {
  if (typeof reference === 'string') {
    return reference;
  }
  if (reference && typeof reference === 'object') {
    if (typeof reference._id === 'string') {
      return reference._id;
    }
    if (typeof reference.id === 'string') {
      return reference.id;
    }
  }
  return null;
}

async function runInMemoryTest() {
  const collections = {
    Users: [
      { _id: 'user-1', isActive: true },
      { _id: 'user-2', isActive: true },
    ],
    Sessions: [],
    Categories: [{ _id: 'category-1', isActive: true }],
    Cities: [
      { _id: 'city-1', isActive: true },
      { _id: 'city-2', isActive: true },
    ],
    Areas: [
      { _id: 'area-1', cityId: 'city-1', isActive: true },
      { _id: 'area-2', cityId: 'city-2', isActive: true },
    ],
    UserUploads: [
      {
        _id: 'upload-1',
        userId: 'user-1',
        fileId: 'media_123',
        fileUrl: 'https://static.wixstatic.com/media/media_123/photo.jpg',
        fileName: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeInBytes: 1024,
        status: 'ready',
        quotaExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
      {
        _id: 'upload-2',
        userId: 'user-2',
        fileId: 'media_foreign',
        fileUrl: 'https://static.wixstatic.com/media/media_foreign/photo.jpg',
        fileName: 'foreign.jpg',
        mimeType: 'image/jpeg',
        sizeInBytes: 1024,
        status: 'ready',
        quotaExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
      {
        _id: 'upload-3',
        userId: 'user-1',
        fileId: 'media_large',
        fileUrl: 'https://static.wixstatic.com/media/media_large/photo.jpg',
        fileName: 'large.jpg',
        mimeType: 'image/jpeg',
        sizeInBytes: MAX_IMAGE_BYTES + 1,
        status: 'ready',
        quotaExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    ],
    AppConfig: [{ _id: 'app-config-1', appEnabled: true, message: 'Maintenance message' }],
    Listings: [],
  };
  let nextItemId = 0;

  const client = {
    items: {
      async get(collection, id) {
        return collections[collection].find((item) => item._id === id) ?? null;
      },
      async insert(collection, item) {
        const saved = { ...item, _id: `${collection}-${++nextItemId}` };
        collections[collection].push(saved);
        return saved;
      },
      async update(collection, item) {
        const index = collections[collection].findIndex((record) => record._id === item._id);
        if (index < 0) {
          return null;
        }
        collections[collection][index] = { ...item };
        return collections[collection][index];
      },
      async remove(collection, id) {
        const index = collections[collection].findIndex((item) => item._id === id);
        return index < 0 ? null : collections[collection].splice(index, 1)[0];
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
        let pageLimit = Infinity;
        let pageOffset = 0;
        let sortField;
        let sortDirection = 1;
        const matchesFilters = (item, currentFilters) => currentFilters.every((filter) => {
          if (typeof filter === 'function') {
            return filter(item);
          }
          const [field, operator, value] = filter;
          if (operator === 'eq') return item[field] === value;
          if (operator === 'ne') return item[field] !== value;
          if (operator === 'empty') return item[field] === undefined || item[field] === null;
          if (operator === 'contains') {
            return String(item[field] ?? '').toLowerCase().includes(String(value).toLowerCase());
          }
          const itemValue = new Date(item[field]).getTime();
          const filterValue = new Date(value).getTime();
          return operator === 'gt' ? itemValue > filterValue : itemValue < filterValue;
        });
        const query = {
          eq(field, value) {
            filters.push([field, 'eq', value]);
            return query;
          },
          ne(field, value) {
            filters.push([field, 'ne', value]);
            return query;
          },
          isEmpty(field) {
            filters.push([field, 'empty']);
            return query;
          },
          contains(field, value) {
            filters.push([field, 'contains', value]);
            return query;
          },
          or(otherQuery) {
            const leftFilters = filters.splice(0);
            filters.push((item) => (
              matchesFilters(item, leftFilters) || matchesFilters(item, otherQuery.filters)
            ));
            return query;
          },
          and(otherQuery) {
            filters.push((item) => matchesFilters(item, otherQuery.filters));
            return query;
          },
          gt(field, value) {
            filters.push([field, 'gt', value]);
            return query;
          },
          lt(field, value) {
            filters.push([field, 'lt', value]);
            return query;
          },
          limit(value) {
            pageLimit = value;
            return query;
          },
          skip(value) {
            pageOffset = value;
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
          get filters() {
            return filters;
          },
          async find() {
            let items = collections[collection].filter((item) => matchesFilters(item, filters));
            if (sortField) {
              items = [...items].sort((left, right) => (
                String(left[sortField]).localeCompare(String(right[sortField])) * sortDirection
              ));
            }
            const pageItems = items.slice(pageOffset, pageOffset + pageLimit);
            return {
              items: pageItems,
              hasNext: () => pageOffset + pageItems.length < items.length,
            };
          },
        };
        return query;
      },
    },
  };

  const ownerSession = await createUserSession('user-1', { client });
  const otherSession = await createUserSession('user-2', { client });
  const mediaReference = 'wix:image://v1/media_123/photo.jpg#originWidth=800&originHeight=600';
  const foreignMediaReference = 'wix:image://v1/media_foreign/photo.jpg';
  const oversizedMediaReference = 'wix:image://v1/media_large/photo.jpg';
  const validListing = {
    title: 'Used bicycle',
    description: 'Good condition',
    price: 250,
    categoryId: 'category-1',
    cityId: 'city-1',
    areaId: 'area-1',
    contactNumber: '03001234567',
  };

  const created = await createListing({
    client,
    sessionToken: ownerSession.token,
    listing: { ...validListing, images: [mediaReference] },
  });
  assert.equal(created.userId, 'user-1');
  assert.equal(created.status, 'pending');
  assert.equal(created.listingType, 'sale');
  assert.equal(serializeListing(created).listingType, 'sale');
  assert.deepEqual(created.images, [{ src: mediaReference }]);
  assert.equal((await getListingById({ client, listingId: created._id }))._id, created._id);
  assert.equal((await listListings({ client, categoryId: 'category-1', areaId: 'area-1' })).length, 1);
  collections.Listings.push(
    { _id: 'approved-1', status: 'approved', categoryId: 'category-1', areaId: 'area-1' },
    { _id: 'approved-2', status: 'approved', categoryId: 'category-1', areaId: 'area-1' },
  );
  const firstApprovedPage = await listListingsPage({ client, limit: 1, offset: 0 });
  assert.deepEqual(firstApprovedPage.items.map((item) => item._id), ['approved-1']);
  assert.equal(firstApprovedPage.hasNext, true);
  const nextApprovedPage = await listListingsPage({ client, limit: 1, offset: 1 });
  assert.deepEqual(nextApprovedPage.items.map((item) => item._id), ['approved-2']);
  assert.equal(nextApprovedPage.hasNext, false);
  const legacyApproved = {
    _id: 'legacy-approved',
    title: 'Legacy listing',
    description: 'Older bicycle in good condition',
    status: 'approved',
    categoryId: 'category-1',
    areaId: 'area-1',
    images: [],
    _createdDate: '2026-01-02T00:00:00.000Z',
  };
  const wantedApproved = {
    _id: 'wanted-approved',
    title: 'Wanted listing',
    description: 'Looking for a small fishing boat',
    status: 'approved',
    listingType: 'wanted',
    categoryId: 'category-1',
    areaId: 'area-1',
    images: [],
    _createdDate: '2026-01-03T00:00:00.000Z',
  };
  collections.Listings.push(legacyApproved, wantedApproved);
  assert.equal(serializeListing(legacyApproved).listingType, 'sale');
  assert.equal(serializeListing(legacyApproved).createdAt, legacyApproved._createdDate);

  const saleCategoryPage = await listListingsPage({
    client,
    categoryId: 'category-1',
    listingType: 'sale',
    limit: 20,
    offset: 0,
  });
  assert.ok(saleCategoryPage.items.some((item) => item._id === legacyApproved._id));
  assert.ok(saleCategoryPage.items.every((item) => item.listingType !== 'wanted'));
  const wantedCategoryPage = await listListingsPage({
    client,
    categoryId: 'category-1',
    listingType: 'wanted',
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(wantedCategoryPage.items.map((item) => item._id), [wantedApproved._id]);

  const listingsHandler = createListingsHandler({ createClient: () => client });
  const wantedApiResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: '/api/listings?listingType=wanted&categoryId=category-1&limit=20&offset=0',
    headers: {},
  });
  assert.equal(wantedApiResponse.statusCode, 200);
  assert.deepEqual(wantedApiResponse.body.data.map((item) => item.id), [wantedApproved._id]);
  const titleSearchResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: '/api/listings?listingType=wanted&categoryId=category-1&search=Wanted',
    headers: {},
  });
  assert.deepEqual(titleSearchResponse.body.data.map((item) => item.id), [wantedApproved._id]);
  const descriptionSearchResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: '/api/listings?listingType=wanted&categoryId=category-1&search=fishing',
    headers: {},
  });
  assert.deepEqual(
    descriptionSearchResponse.body.data.map((item) => item.id),
    [wantedApproved._id],
  );
  const oversizedSearchResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: `/api/listings?search=${'a'.repeat(101)}`,
    headers: {},
  });
  assert.equal(oversizedSearchResponse.statusCode, 400);
  const defaultListingsResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: '/api/listings?categoryId=category-1&limit=20&offset=0',
    headers: {},
  });
  assert.equal(defaultListingsResponse.statusCode, 200);
  assert.ok(defaultListingsResponse.body.data.some((item) => item.id === legacyApproved._id));
  assert.ok(defaultListingsResponse.body.data.every((item) => item.listingType === 'sale'));
  const invalidTypeResponse = await invokeApiHandler(listingsHandler, {
    method: 'GET',
    url: '/api/listings?listingType=other',
    headers: {},
  });
  assert.equal(invalidTypeResponse.statusCode, 400);
  const disabledListingsHandler = createListingsHandler({
    createClient: () => client,
    getAppConfig: async () => ({ appEnabled: false, message: 'Beta is paused.' }),
  });
  const disabledListingsResponse = await invokeApiHandler(disabledListingsHandler, {
    method: 'GET',
    url: '/api/listings',
    headers: {},
  });
  assert.equal(disabledListingsResponse.statusCode, 503);
  assert.equal(disabledListingsResponse.body.error.code, 'app_disabled');
  assert.equal(disabledListingsResponse.body.error.message, 'Beta is paused.');
  const configHandler = createAppConfigHandler({
    readConfig: async () => ({ appEnabled: false, message: 'Beta is paused.' }),
  });
  const publicConfigResponse = await invokeApiHandler(configHandler, {
    method: 'GET',
    url: '/api/app-config',
    headers: {},
  });
  assert.equal(publicConfigResponse.statusCode, 200);
  assert.deepEqual(publicConfigResponse.body.data, {
    appEnabled: false,
    message: 'Beta is paused.',
  });

  let configCollectionExists = false;
  const configRecords = [];
  const configSetupClient = {
    collections: {
      async listDataCollections() {
        return { collections: configCollectionExists ? [{ _id: 'AppConfig' }] : [] };
      },
      async createDataCollection(schema) {
        assert.deepEqual(schema, COLLECTIONS.find((collection) => collection._id === 'AppConfig'));
        configCollectionExists = true;
        return { _id: 'AppConfig' };
      },
    },
    items: {
      query(collection) {
        assert.equal(collection, 'AppConfig');
        return {
          limit() {
            return this;
          },
          async find() {
            return { items: configRecords };
          },
        };
      },
      async insert(collection, item) {
        assert.equal(collection, 'AppConfig');
        const record = { ...item, _id: 'app-config-created' };
        configRecords.push(record);
        return record;
      },
    },
  };
  await setupAppConfig({ client: configSetupClient, apply: true });
  await setupAppConfig({ client: configSetupClient, apply: true });
  assert.equal(configRecords.length, 1);
  assert.deepEqual(configRecords[0], {
    appEnabled: true,
    message: DEFAULT_APP_CONFIG_MESSAGE,
    _id: 'app-config-created',
  });
  assert.deepEqual(await getAppConfig({ client: configSetupClient }), {
    appEnabled: true,
    message: DEFAULT_APP_CONFIG_MESSAGE,
  });

  const schemaFields = [
    { key: 'title', type: 'TEXT' },
    { key: 'images', type: 'MEDIA_GALLERY' },
    { key: 'imageUrls', type: 'TEXT' },
  ];
  const schemaPermissions = [{ role: 'ADMIN', permission: 'MANAGE' }];
  const schemaClient = {
    collections: {
      async getDataCollection() {
        return { fields: [...schemaFields], permissions: schemaPermissions };
      },
      async createDataCollectionField(_collectionId, { field }) {
        schemaFields.push(field);
      },
    },
  };
  await addListingTypeField({ client: schemaClient, apply: true });
  assert.ok(schemaFields.some((field) => field.key === 'listingType' && field.type === 'TEXT'));
  assert.ok(schemaFields.some((field) => field.key === 'images' && field.type === 'MEDIA_GALLERY'));
  assert.ok(schemaFields.some((field) => field.key === 'imageUrls' && field.type === 'TEXT'));
  assert.deepEqual(schemaPermissions, [{ role: 'ADMIN', permission: 'MANAGE' }]);
  collections.Listings.push(
    {
      _id: 'owner-approved',
      title: 'Owner approved listing',
      description: 'Visible to its owner',
      price: 100,
      images: [],
      categoryId: 'category-1',
      cityId: 'city-1',
      areaId: 'area-1',
      contactNumber: '03001234567',
      userId: 'user-1',
      status: 'approved',
      _createdDate: '2026-01-02T00:00:00.000Z',
    },
    {
      _id: 'other-pending',
      title: 'Other user pending listing',
      description: 'Private to another user',
      price: 100,
      images: [],
      userId: 'user-2',
      status: 'pending',
      _createdDate: '2026-01-03T00:00:00.000Z',
    },
  );
  const ownFirstPage = await listUserListingsPage({
    client,
    userId: 'user-1',
    limit: 1,
    offset: 0,
  });
  const ownSecondPage = await listUserListingsPage({
    client,
    userId: 'user-1',
    limit: 1,
    offset: 1,
  });
  assert.equal(ownFirstPage.items.length, 1);
  assert.equal(ownFirstPage.hasNext, true);
  assert.equal(ownSecondPage.items.length, 1);
  assert.equal(ownSecondPage.hasNext, false);
  assert.deepEqual(
    [...ownFirstPage.items, ...ownSecondPage.items].map((item) => item.status).sort(),
    ['approved', 'pending'],
  );
  assert.ok(
    [...ownFirstPage.items, ...ownSecondPage.items]
      .every((item) => getReferenceId(item.userId) === 'user-1'),
  );

  const mineHandler = createMineListingsHandler({ createClient: () => client });
  const unauthenticatedResponse = await invokeApiHandler(mineHandler, {
    method: 'GET',
    url: '/api/listings/mine',
    headers: {},
  });
  assert.equal(unauthenticatedResponse.statusCode, 401);
  const invalidSessionResponse = await invokeApiHandler(mineHandler, {
    method: 'GET',
    url: '/api/listings/mine',
    headers: { authorization: `Bearer ${'A'.repeat(43)}` },
  });
  assert.equal(invalidSessionResponse.statusCode, 401);

  const isolatedResponse = await invokeApiHandler(mineHandler, {
    method: 'GET',
    url: '/api/listings/mine?userId=user-2&limit=1&offset=0',
    headers: { authorization: `Bearer ${ownerSession.token}` },
  });
  assert.equal(isolatedResponse.statusCode, 200);
  assert.equal(isolatedResponse.body.data.length, 1);
  assert.equal(isolatedResponse.body.data[0].status, 'pending');
  assert.equal(isolatedResponse.body.data[0].id, created._id);
  assert.equal(isolatedResponse.body.pagination.hasMore, true);
  const secondIsolatedPage = await invokeApiHandler(mineHandler, {
    method: 'GET',
    url: '/api/listings/mine?userId=user-2&limit=1&offset=1',
    headers: { authorization: `Bearer ${ownerSession.token}` },
  });
  assert.equal(secondIsolatedPage.statusCode, 200);
  assert.equal(secondIsolatedPage.body.data.length, 1);
  assert.equal(secondIsolatedPage.body.data[0].status, 'approved');
  assert.equal(secondIsolatedPage.body.pagination.hasMore, false);

  const wantedWithoutPhotos = await createListing({
    client,
    sessionToken: ownerSession.token,
    listing: { ...validListing, listingType: 'wanted' },
  });
  assert.equal(wantedWithoutPhotos.listingType, 'wanted');
  assert.deepEqual(wantedWithoutPhotos.images, []);
  assert.equal(wantedWithoutPhotos.imageUrls, '[]');
  assert.deepEqual(serializeListing(wantedWithoutPhotos).images, []);
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, listingType: 'rent' },
    }),
    /listingType must be either "sale" or "wanted"/,
  );
  await assert.rejects(
    updateListing({
      client,
      sessionToken: otherSession.token,
      listingId: wantedWithoutPhotos._id,
      updates: { listingType: 'sale' },
    }),
    /Only the listing owner/,
  );

  const cloudinaryImageUrl =
    'https://res.cloudinary.com/test-cloud/image/upload/v1/ormara_uploads/photo.jpg';
  collections.UserUploads.push({
    _id: 'cloudinary-upload',
    userId: 'user-1',
    fileId: 'cloudinary:ormara_uploads/photo',
    fileUrl: cloudinaryImageUrl,
    fileName: 'photo.jpg',
    mimeType: 'image/jpeg',
    sizeInBytes: 1024,
    status: 'ready',
    quotaExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  const cloudinaryListing = await createListing({
    client,
    sessionToken: ownerSession.token,
    listing: { ...validListing, images: [cloudinaryImageUrl] },
  });
  assert.deepEqual(cloudinaryListing.images, []);
  assert.equal(cloudinaryListing.imageUrls, JSON.stringify([cloudinaryImageUrl]));
  assert.deepEqual(serializeListing(cloudinaryListing).images, [cloudinaryImageUrl]);
  await assert.rejects(
    createListing({
      client,
      sessionToken: otherSession.token,
      listing: { ...validListing, images: [cloudinaryImageUrl] },
    }),
    /not available to this user/,
  );

  const updated = await updateListing({
    client,
    sessionToken: ownerSession.token,
    listingId: created._id,
    updates: {
      price: 200,
      images: [{ src: mediaReference }],
      listingType: 'wanted',
    },
  });
  assert.equal(updated.price, 200);
  assert.equal(updated.listingType, 'wanted');
  assert.deepEqual(updated.images, [{ src: mediaReference }]);
  assert.equal(updated.userId, 'user-1');

  await assert.rejects(
    updateListing({
      client,
      sessionToken: otherSession.token,
      listingId: created._id,
      updates: { price: 100 },
    }),
    /Only the listing owner/,
  );
  await assert.rejects(
    deleteListing({ client, sessionToken: otherSession.token, listingId: created._id }),
    /Only the listing owner/,
  );
  await assert.rejects(
    createListing({ client, sessionToken: 'invalid', listing: {} }),
    /valid active-user session/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, price: -1 },
    }),
    /price must be/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, areaId: 'other-area' },
    }),
    /area does not exist/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, areaId: 'area-2' },
    }),
    /area does not belong/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, categoryId: 'missing-category' },
    }),
    /category does not exist/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, cityId: 'missing-city' },
    }),
    /city does not exist/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, userId: 'user-2' },
    }),
    /cannot be set here/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, title: ' ' },
    }),
    /title is required/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, images: [foreignMediaReference] },
    }),
    /not available to this user/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, images: [oversizedMediaReference] },
    }),
    /not available to this user/,
  );
  await assert.rejects(
    createListing({
      client,
      sessionToken: ownerSession.token,
      listing: { ...validListing, images: Array(4).fill(mediaReference) },
    }),
    /no more than 3/,
  );
  assert.throws(
    () => validateImageUploadInput({
      fileName: 'large.jpg',
      mimeType: 'image/jpeg',
      sizeInBytes: MAX_IMAGE_BYTES + 1,
    }),
    /2 MiB/,
  );

  assert.equal((await deleteListing({
    client,
    sessionToken: ownerSession.token,
    listingId: created._id,
  }))._id, created._id);
  assert.equal(await getListingById({ client, listingId: created._id }), null);
  console.log('Listing CRUD checks passed (in-memory; no Wix listing records created).');
}

async function invokeApiHandler(handler, request) {
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  };
  await handler(request, response);
  return {
    statusCode: response.statusCode,
    body: response.body,
  };
}

async function listActiveItems(client, collection) {
  const result = await client.items
    .query(collection)
    .limit(1000)
    .find({ consistentRead: true });

  return (result.items ?? []).filter((item) => item.isActive === true);
}

async function getRemoteCatalog(client) {
  const [categories, cities, areas] = await Promise.all([
    listActiveItems(client, 'Categories'),
    listActiveItems(client, 'Cities'),
    listActiveItems(client, 'Areas'),
  ]);
  const missing = [];

  if (categories.length === 0) {
    missing.push('active Categories');
  }
  if (cities.length === 0) {
    missing.push('active Cities');
  }
  if (areas.length === 0) {
    missing.push('active Areas');
  }
  if (missing.length > 0) {
    throw new Error(`Missing data required for the remote test: ${missing.join(', ')}.`);
  }

  const location = cities
    .map((city) => ({
      city,
      area: areas.find((area) => getReferenceId(area.cityId) === city._id),
    }))
    .find((entry) => entry.area);

  if (!location) {
    throw new Error('No active Area is linked to an active City; the remote test cannot continue.');
  }

  return { category: categories[0], ...location };
}

async function getForeignListing(client, userId) {
  const listings = await listListings({ client });
  return listings.find((listing) => getReferenceId(listing.userId) !== userId) ?? null;
}

async function runRemoteTest() {
  const client = createWixAdminClient();
  const { category, city, area } = await getRemoteCatalog(client);
  let session;
  let listingId;
  const testTitle = `Temporary listing test ${randomUUID()}`;
  let testError;
  const cleanupErrors = [];

  console.log(
    `Using existing category "${category.name ?? category._id}", city "${city.name ?? city._id}", `
    + `and area "${area.name ?? area._id}".`,
  );

  try {
    const email = await promptLine('Email of an existing user: ');
    let password = await promptPassword();
    try {
      session = await loginUser({ client, email, password });
    } finally {
      password = '';
    }

    if (!session) {
      throw new Error('Login failed: invalid credentials or inactive account.');
    }

    const user = await client.items.get('Users', session.userId);
    let contactNumber = typeof user?.phone === 'string' ? user.phone.trim() : '';
    if (!contactNumber) {
      contactNumber = (await promptLine('Contact number for the temporary listing: ')).trim();
    }
    if (!contactNumber) {
      throw new Error('A contact number is required to create the test listing.');
    }

    const created = await createListing({
      client,
      sessionToken: session.token,
      listing: {
        title: testTitle,
        description: 'Temporary listing created by the CLI integration test.',
        price: 0,
        categoryId: category._id,
        cityId: city._id,
        areaId: area._id,
        contactNumber,
      },
    });
    listingId = created._id;
    if (typeof listingId !== 'string' || listingId.length === 0) {
      throw new Error('Wix did not return an ID for the temporary listing.');
    }
    assert.equal(getReferenceId(created.userId), session.userId, 'listing owner must come from the session');

    const retrieved = await getListingById({ client, listingId });
    assert.equal(retrieved?._id, listingId, 'created listing must be retrievable');
    assert.equal((retrieved.images ?? []).length, 0, 'the test listing should not attach an unowned image');

    const updatedDescription = 'Temporary listing updated by the CLI integration test.';
    const updated = await updateListing({
      client,
      sessionToken: session.token,
      listingId,
      updates: { description: updatedDescription },
    });
    assert.equal(updated.description, updatedDescription, 'listing update must persist');

    const categoryMatches = await listListings({ client, categoryId: category._id });
    assert.ok(
      categoryMatches.some((listing) => listing._id === listingId),
      'category filter must include the test listing',
    );
    const areaMatches = await listListings({ client, areaId: area._id });
    assert.ok(
      areaMatches.some((listing) => listing._id === listingId),
      'area filter must include the test listing',
    );

    await assert.rejects(
      updateListing({
        client,
        sessionToken: session.token,
        listingId,
        updates: { userId: 'another-user' },
      }),
      /cannot be set here/,
    );
    const foreignListing = await getForeignListing(client, session.userId);
    if (foreignListing) {
      await assert.rejects(
        updateListing({
          client,
          sessionToken: session.token,
          listingId: foreignListing._id,
          updates: { title: foreignListing.title },
        }),
        /Only the listing owner/,
      );
      console.log('Cross-owner update was rejected for an existing listing.');
    } else {
      console.log('No other-owner listing exists; owner assignment and userId tampering were verified.');
    }

    await deleteListing({ client, sessionToken: session.token, listingId });
    if (await getListingById({ client, listingId })) {
      throw new Error('The temporary listing still exists after deletion.');
    }
    listingId = undefined;
    console.log('Remote listing CRUD, category/area filters, owner assignment, and deletion checks passed.');
  } catch (error) {
    testError = error;
  } finally {
    if (session) {
      try {
        if (!listingId) {
          const result = await client.items
            .query('Listings')
            .eq('title', testTitle)
            .limit(10)
            .find({ consistentRead: true });
          listingId = (result.items ?? []).find(
            (listing) => getReferenceId(listing.userId) === session.userId,
          )?._id;
        }

        if (listingId && await getListingById({ client, listingId })) {
          await deleteListing({ client, sessionToken: session.token, listingId });
          if (await getListingById({ client, listingId })) {
            throw new Error('The temporary listing remains after cleanup.');
          }
        }
      } catch (error) {
        cleanupErrors.push(`listing cleanup failed: ${error.message}`);
      }
    }

    if (session) {
      try {
        if (!(await logoutUserSession(session.token, { client }))) {
          throw new Error('The temporary session was not found during logout.');
        }
      } catch (error) {
        cleanupErrors.push(`session logout failed: ${error.message}`);
      }
      session.token = '';
    }
  }

  if (testError || cleanupErrors.length > 0) {
    const messages = [];
    if (testError) {
      messages.push(`test failed: ${testError.message}`);
    }
    messages.push(...cleanupErrors);
    throw new Error(messages.join('; '));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    await runInMemoryTest();
    return;
  }
  if (args.length === 1 && args[0] === '--remote') {
    await runRemoteTest();
    return;
  }

  throw new Error('Usage: npm run test:listings [-- --remote]');
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
  console.error(`Listing test failed: ${message}`);
  process.exitCode = 1;
});
