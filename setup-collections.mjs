import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWixAdminClient } from './wix-admin.mjs';

const PAGE_SIZE = 1000;

const adminOnlyPermissions = () => ({
  insert: 'ADMIN',
  update: 'ADMIN',
  remove: 'ADMIN',
  read: 'ADMIN',
});

const defineCollection = (id, fields, displayField, publicRead = false) => ({
  _id: id,
  displayName: id,
  displayField,
  fields,
  permissions: {
    ...adminOnlyPermissions(),
    ...(publicRead ? { read: 'ANYONE' } : {}),
  },
});

// Wix automatically provides _createdDate and _updatedDate for collection items.
export const COLLECTIONS = [
  defineCollection('Users', [
    { key: 'name', type: 'TEXT' },
    { key: 'email', type: 'TEXT' },
    { key: 'phone', type: 'TEXT' },
    { key: 'authUserId', type: 'TEXT' },
    { key: 'passwordHash', type: 'TEXT' },
    { key: 'isActive', type: 'BOOLEAN' },
  ], 'name'),
  defineCollection('AuthRateLimits', [
    { key: 'keyHash', type: 'TEXT' },
    { key: 'expiresAt', type: 'DATETIME' },
  ], 'keyHash'),
  defineCollection('Sessions', [
    { key: 'tokenHash', type: 'TEXT' },
    {
      key: 'userId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Users' } },
    },
    { key: 'expiresAt', type: 'DATETIME' },
  ], 'tokenHash'),
  defineCollection('UserUploads', [
    {
      key: 'userId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Users' } },
    },
    { key: 'fileName', type: 'TEXT' },
    { key: 'mimeType', type: 'TEXT' },
    { key: 'sizeInBytes', type: 'NUMBER' },
    { key: 'status', type: 'TEXT' },
    { key: 'fileId', type: 'TEXT' },
    { key: 'fileUrl', type: 'TEXT' },
    { key: 'quotaExpiresAt', type: 'DATETIME' },
    { key: 'expiresAt', type: 'DATETIME' },
  ], 'fileName'),
  defineCollection('Cities', [
    { key: 'name', type: 'TEXT' },
    { key: 'slug', type: 'TEXT' },
    { key: 'isActive', type: 'BOOLEAN' },
  ], 'name', true),
  defineCollection('Areas', [
    { key: 'name', type: 'TEXT' },
    {
      key: 'cityId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Cities' } },
    },
    { key: 'isActive', type: 'BOOLEAN' },
  ], 'name', true),
  defineCollection('Categories', [
    { key: 'name', type: 'TEXT' },
    { key: 'slug', type: 'TEXT' },
    { key: 'icon', type: 'TEXT' },
    { key: 'sortOrder', type: 'NUMBER' },
    { key: 'isActive', type: 'BOOLEAN' },
  ], 'name', true),
  defineCollection('Listings', [
    { key: 'title', type: 'TEXT' },
    { key: 'description', type: 'TEXT' },
    { key: 'price', type: 'NUMBER' },
    { key: 'listingType', type: 'TEXT' },
    { key: 'images', type: 'MEDIA_GALLERY' },
    { key: 'imageUrls', type: 'TEXT' },
    {
      key: 'categoryId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Categories' } },
    },
    {
      key: 'cityId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Cities' } },
    },
    {
      key: 'areaId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Areas' } },
    },
    {
      key: 'userId',
      type: 'REFERENCE',
      typeMetadata: { reference: { referencedCollectionId: 'Users' } },
    },
    { key: 'contactNumber', type: 'TEXT' },
    { key: 'status', type: 'TEXT' },
  ], 'title'),
  defineCollection('AppConfig', [
    { key: 'appEnabled', type: 'BOOLEAN' },
    { key: 'message', type: 'TEXT' },
  ], 'message'),
];

async function getExistingCollectionIds(client) {
  const ids = new Set();
  let offset = 0;

  while (true) {
    const result = await client.collections.listDataCollections({
      paging: { limit: PAGE_SIZE, offset },
    });
    const collections = result.collections ?? [];

    for (const collection of collections) {
      if (collection._id) {
        ids.add(collection._id);
      }
    }

    if (collections.length < PAGE_SIZE) {
      return ids;
    }

    offset += collections.length;
  }
}

export async function setupCollections({ client, apply = false } = {}) {
  const wixClient = client ?? createWixAdminClient();
  const existingIds = await getExistingCollectionIds(wixClient);

  for (const schema of COLLECTIONS) {
    if (existingIds.has(schema._id)) {
      console.log(`SKIP ${schema._id}: already exists; left unchanged.`);
      continue;
    }

    if (!apply) {
      console.log(`DRY RUN ${schema._id}: would create collection.`);
      continue;
    }

    const createdCollection = await wixClient.collections.createDataCollection(schema);
    if (!createdCollection?._id) {
      throw new Error(`Wix did not return an _id after creating ${schema._id}.`);
    }

    existingIds.add(createdCollection._id);
    console.log(`CREATED ${createdCollection._id}.`);
  }

  if (!apply) {
    console.log('Dry run complete. Review the schema, then pass --apply to create missing collections.');
  } else {
    console.log('Collection setup complete.');
  }
}

function getMode(args) {
  if (args.some((arg) => arg !== '--apply' && arg !== '--dry-run')) {
    throw new Error('Usage: node setup-collections.mjs [--dry-run | --apply]');
  }

  if (args.includes('--apply') && args.includes('--dry-run')) {
    throw new Error('Choose either --dry-run or --apply, not both.');
  }

  return args.includes('--apply');
}

async function main() {
  await setupCollections({ apply: getMode(process.argv.slice(2)) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error
      ? error.message
      : 'Unexpected error; details omitted.';
    console.error(`Collection setup failed: ${message}`);
    process.exitCode = 1;
  });
}
