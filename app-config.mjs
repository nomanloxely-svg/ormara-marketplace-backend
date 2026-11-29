import { createWixAdminClient } from './wix-admin.mjs';

export const APP_CONFIG_COLLECTION = 'AppConfig';
export const DEFAULT_APP_CONFIG_MESSAGE =
  'Ormara Marketplace is temporarily unavailable. Please contact the administrator.';

export async function getAppConfig({ client = createWixAdminClient() } = {}) {
  const result = await client.items
    .query(APP_CONFIG_COLLECTION)
    .limit(1)
    .find({ consistentRead: true });
  const record = result.items?.[0];
  if (!record || typeof record.appEnabled !== 'boolean') {
    throw new Error('AppConfig must contain a record with a boolean appEnabled value.');
  }

  return {
    appEnabled: record.appEnabled,
    message: typeof record.message === 'string'
      ? record.message
      : DEFAULT_APP_CONFIG_MESSAGE,
  };
}
