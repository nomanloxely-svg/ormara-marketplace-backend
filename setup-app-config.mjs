import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_CONFIG_COLLECTION, DEFAULT_APP_CONFIG_MESSAGE } from './app-config.mjs';
import { COLLECTIONS } from './setup-collections.mjs';
import { createWixAdminClient } from './wix-admin.mjs';

const PAGE_SIZE = 1000;

async function getCollectionIds(client) {
  const ids = new Set();
  let offset = 0;
  while (true) {
    const result = await client.collections.listDataCollections({
      paging: { limit: PAGE_SIZE, offset },
    });
    const collections = result.collections ?? [];
    for (const collection of collections) {
      if (collection._id) ids.add(collection._id);
    }
    if (collections.length < PAGE_SIZE) return ids;
    offset += collections.length;
  }
}

export async function setupAppConfig({ client = createWixAdminClient(), apply = false } = {}) {
  const collectionIds = await getCollectionIds(client);
  if (!collectionIds.has(APP_CONFIG_COLLECTION)) {
    if (!apply) {
      console.log(`DRY RUN ${APP_CONFIG_COLLECTION}: would create collection and default record.`);
      return;
    }

    const schema = COLLECTIONS.find((collection) => collection._id === APP_CONFIG_COLLECTION);
    if (!schema) {
      throw new Error(`${APP_CONFIG_COLLECTION} collection schema is not defined.`);
    }
    const created = await client.collections.createDataCollection(schema);
    if (created?._id !== APP_CONFIG_COLLECTION) {
      throw new Error(`Wix did not create the expected ${APP_CONFIG_COLLECTION} collection.`);
    }
  }

  const existing = await client.items
    .query(APP_CONFIG_COLLECTION)
    .limit(1)
    .find({ consistentRead: true });
  if (existing.items?.length) {
    console.log(`${APP_CONFIG_COLLECTION} already has a record; left unchanged.`);
    return;
  }
  if (!apply) {
    console.log(`DRY RUN ${APP_CONFIG_COLLECTION}: would insert appEnabled=true default record.`);
    return;
  }

  const record = await client.items.insert(APP_CONFIG_COLLECTION, {
    appEnabled: true,
    message: DEFAULT_APP_CONFIG_MESSAGE,
  });
  if (!record?._id) {
    throw new Error(`Wix did not create the default ${APP_CONFIG_COLLECTION} record.`);
  }
  console.log(`Created the default ${APP_CONFIG_COLLECTION} record with appEnabled=true.`);
}

function getApplyMode(args) {
  if (args.some((arg) => arg !== '--apply' && arg !== '--dry-run')) {
    throw new Error('Usage: node setup-app-config.mjs [--dry-run | --apply]');
  }
  if (args.includes('--apply') && args.includes('--dry-run')) {
    throw new Error('Choose either --apply or --dry-run, not both.');
  }
  return args.includes('--apply');
}

async function main() {
  await setupAppConfig({ apply: getApplyMode(process.argv.slice(2)) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`AppConfig setup failed: ${message}`);
    process.exitCode = 1;
  });
}
