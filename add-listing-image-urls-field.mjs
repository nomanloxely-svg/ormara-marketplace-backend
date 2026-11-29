import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWixAdminClient } from './wix-admin.mjs';

const COLLECTION_ID = 'Listings';
const IMAGE_FIELD = { key: 'images', type: 'MEDIA_GALLERY' };
const URL_FIELD = { key: 'imageUrls', type: 'TEXT' };

export async function addListingImageUrlsField({ client, apply = false } = {}) {
  const wixClient = client ?? createWixAdminClient();
  const existing = await wixClient.collections.getDataCollection(COLLECTION_ID);
  const imagesField = existing.fields?.find((field) => field.key === IMAGE_FIELD.key);
  if (imagesField?.type !== IMAGE_FIELD.type) {
    throw new Error('Listings.images must remain a MEDIA_GALLERY field; no schema change was made.');
  }

  const urlField = existing.fields?.find((field) => field.key === URL_FIELD.key);
  if (urlField) {
    if (urlField.type !== URL_FIELD.type) {
      throw new Error(`Listings.${URL_FIELD.key} exists with type ${urlField.type}, not TEXT.`);
    }
    console.log('SKIP Listings.imageUrls: field already exists.');
    return;
  }

  if (!apply) {
    console.log('DRY RUN: would add Listings.imageUrls as TEXT; existing fields would remain unchanged.');
    return;
  }

  const originalPermissions = JSON.stringify(existing.permissions ?? {});
  await wixClient.collections.createDataCollectionField(COLLECTION_ID, { field: URL_FIELD });

  const updated = await wixClient.collections.getDataCollection(COLLECTION_ID);
  const addedField = updated.fields?.find((field) => field.key === URL_FIELD.key);
  const preservedImagesField = updated.fields?.find((field) => field.key === IMAGE_FIELD.key);
  if (addedField?.type !== URL_FIELD.type || preservedImagesField?.type !== IMAGE_FIELD.type) {
    throw new Error('Wix did not confirm both Listings image fields after the schema update.');
  }
  if (JSON.stringify(updated.permissions ?? {}) !== originalPermissions) {
    throw new Error('Listings permissions changed unexpectedly; review the collection settings.');
  }

  console.log('ADDED Listings.imageUrls as TEXT; the existing media gallery and records were left unchanged.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== '--apply')) {
    throw new Error('Usage: node add-listing-image-urls-field.mjs [--apply]');
  }
  await addListingImageUrlsField({ apply: args.includes('--apply') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unexpected error; details omitted.';
    console.error(`Listings schema update failed: ${message}`);
    process.exitCode = 1;
  });
}
