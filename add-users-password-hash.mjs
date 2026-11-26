import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWixAdminClient } from './wix-admin.mjs';

const COLLECTION_ID = 'Users';
const FIELD = { key: 'passwordHash', type: 'TEXT' };

export async function addUsersPasswordHashField({ client, apply = false } = {}) {
  const wixClient = client ?? createWixAdminClient();
  const existing = await wixClient.collections.getDataCollection(COLLECTION_ID);

  if (existing.permissions?.read !== 'ADMIN') {
    throw new Error('Users must remain admin-read-only; no schema change was made.');
  }

  const field = existing.fields?.find((item) => item.key === FIELD.key);

  if (field) {
    if (field.type !== FIELD.type) {
      throw new Error(`Users.${FIELD.key} exists with type ${field.type}, not ${FIELD.type}.`);
    }

    console.log(`SKIP ${COLLECTION_ID}.${FIELD.key}: field already exists.`);
    return;
  }

  if (!apply) {
    console.log(`DRY RUN: would add ${COLLECTION_ID}.${FIELD.key} as ${FIELD.type}.`);
    return;
  }

  await wixClient.collections.createDataCollectionField(COLLECTION_ID, { field: FIELD });

  const updated = await wixClient.collections.getDataCollection(COLLECTION_ID);
  const addedField = updated.fields?.find((item) => item.key === FIELD.key);

  if (addedField?.type !== FIELD.type) {
    throw new Error(`Wix did not confirm ${COLLECTION_ID}.${FIELD.key} as ${FIELD.type}.`);
  }

  if (updated.permissions?.read !== 'ADMIN') {
    throw new Error('Users read permission changed unexpectedly; review the collection settings.');
  }

  console.log(`ADDED ${COLLECTION_ID}.${FIELD.key}; existing fields and records were not replaced.`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== '--apply')) {
    throw new Error('Usage: node add-users-password-hash.mjs [--apply]');
  }

  await addUsersPasswordHashField({ apply: args.includes('--apply') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`Users schema update failed: ${message}`);
    process.exitCode = 1;
  });
}
