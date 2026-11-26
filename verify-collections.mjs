import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COLLECTIONS } from './setup-collections.mjs';
import { createWixAdminClient } from './wix-admin.mjs';

function getCollectionIssues(expected, actual) {
  const issues = [];
  const expectedFields = new Map(expected.fields.map((field) => [field.key, field]));
  const actualFields = (actual.fields ?? []).filter((field) => field.systemField !== true);
  const actualFieldsByKey = new Map();

  for (const field of actualFields) {
    if (actualFieldsByKey.has(field.key)) {
      issues.push(`duplicate field "${field.key}"`);
    }
    actualFieldsByKey.set(field.key, field);
  }

  for (const [key, expectedField] of expectedFields) {
    const actualField = actualFieldsByKey.get(key);
    if (!actualField) {
      issues.push(`missing field "${key}"`);
      continue;
    }

    if (actualField.type !== expectedField.type) {
      issues.push(`field "${key}" type is ${actualField.type}; expected ${expectedField.type}`);
    }

    const expectedReference = expectedField.typeMetadata?.reference?.referencedCollectionId;
    if (expectedReference) {
      const actualReference = actualField.typeMetadata?.reference?.referencedCollectionId;
      if (actualReference !== expectedReference) {
        issues.push(
          `field "${key}" references ${actualReference ?? 'no collection'}; expected ${expectedReference}`,
        );
      }
    }
  }

  for (const key of actualFieldsByKey.keys()) {
    if (!expectedFields.has(key)) {
      issues.push(`unexpected field "${key}"`);
    }
  }

  for (const [operation, expectedRole] of Object.entries(expected.permissions)) {
    const actualRole = actual.permissions?.[operation];
    if (actualRole !== expectedRole) {
      issues.push(`permission "${operation}" is ${actualRole ?? 'unset'}; expected ${expectedRole}`);
    }
  }

  return issues;
}

export async function verifyCollections(client = createWixAdminClient()) {
  let valid = true;

  for (const expected of COLLECTIONS) {
    let actual;
    try {
      actual = await client.collections.getDataCollection(expected._id);
    } catch {
      console.error(`FAIL ${expected._id}: unable to read collection from Wix.`);
      valid = false;
      continue;
    }

    const issues = getCollectionIssues(expected, actual);
    if (issues.length > 0) {
      console.error(`FAIL ${expected._id}: ${issues.join('; ')}`);
      valid = false;
    } else {
      console.log(`OK ${expected._id}: fields, types, references, and permissions match.`);
    }
  }

  if (valid) {
    console.log('All collection schemas verified.');
  } else {
    console.error('Collection schema verification failed.');
  }

  return valid;
}

async function main() {
  if (process.argv.length > 2) {
    throw new Error('Usage: node verify-collections.mjs');
  }

  if (!(await verifyCollections())) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error
      ? error.message
      : 'Unexpected error; details omitted.';
    console.error(`Collection verification failed: ${message}`);
    process.exitCode = 1;
  });
}
