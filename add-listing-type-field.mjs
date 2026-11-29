import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWixAdminClient } from './wix-admin.mjs';

const COLLECTION_ID = 'Listings';
const LISTING_TYPE_FIELD = { key: 'listingType', type: 'TEXT' };

export async function addListingTypeField({ client, apply = false } = {}) {
  const wixClient = client ?? createWixAdminClient();
  const existing = await wixClient.collections.getDataCollection(COLLECTION_ID);
  const listingTypeField = existing.fields?.find(
    (field) => field.key === LISTING_TYPE_FIELD.key,
  );
  if (listingTypeField) {
    if (listingTypeField.type !== LISTING_TYPE_FIELD.type) {
      throw new Error(
        `Listings.${LISTING_TYPE_FIELD.key} exists with type ${listingTypeField.type}, not TEXT.`,
      );
    }
    console.log('SKIP Listings.listingType: field already exists.');
    return;
  }

  if (!apply) {
    console.log('DRY RUN: would add Listings.listingType as TEXT; existing fields would remain unchanged.');
    return;
  }

  const originalPermissions = JSON.stringify(existing.permissions ?? {});
  const originalFields = (existing.fields ?? []).map(({ key, type }) => ({ key, type }));
  await wixClient.collections.createDataCollectionField(
    COLLECTION_ID,
    { field: LISTING_TYPE_FIELD },
  );

  const updated = await wixClient.collections.getDataCollection(COLLECTION_ID);
  const addedField = updated.fields?.find((field) => field.key === LISTING_TYPE_FIELD.key);
  const fieldsPreserved = originalFields.every((field) => (
    updated.fields?.some((updatedField) => (
      updatedField.key === field.key && updatedField.type === field.type
    ))
  ));
  if (addedField?.type !== LISTING_TYPE_FIELD.type || !fieldsPreserved) {
    throw new Error('Wix did not confirm the additive Listings.listingType schema update.');
  }
  if (JSON.stringify(updated.permissions ?? {}) !== originalPermissions) {
    throw new Error('Listings permissions changed unexpectedly; review the collection settings.');
  }

  console.log('ADDED Listings.listingType as TEXT; existing fields and records were left unchanged.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== '--apply')) {
    throw new Error('Usage: node add-listing-type-field.mjs [--apply]');
  }
  await addListingTypeField({ apply: args.includes('--apply') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`Listings schema update failed: ${message}`);
    process.exitCode = 1;
  });
}
