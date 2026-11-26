import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiKeyStrategy, createClient } from '@wix/sdk';
import { collections, items } from '@wix/data';
import { files } from '@wix/media';

const projectDirectory = dirname(fileURLToPath(import.meta.url));
const envFilePath = join(projectDirectory, '.env');

if (existsSync(envFilePath)) {
  process.loadEnvFile(envFilePath);
}

export function createWixAdminClient() {
  const { WIX_API_KEY, WIX_SITE_ID } = process.env;

  if (!WIX_API_KEY || !WIX_SITE_ID) {
    throw new Error(
      'Missing WIX_API_KEY or WIX_SITE_ID. Set them in the environment or project .env file.',
    );
  }

  return createClient({
    auth: ApiKeyStrategy({
      apiKey: WIX_API_KEY,
      siteId: WIX_SITE_ID,
    }),
    modules: {
      collections,
      files,
      items,
    },
  });
}
