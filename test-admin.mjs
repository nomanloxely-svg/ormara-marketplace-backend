
import { createClient, ApiKeyStrategy } from '@wix/sdk';
import { items, collections } from '@wix/data';

const wixClient = createClient({
  auth: ApiKeyStrategy({
    apiKey: process.env.WIX_API_KEY,
    siteId: process.env.WIX_SITE_ID,
  }),
  modules: {
    items,
    collections,
  },
});

try {
  // Test collection management access
  const collection = await wixClient.collections
    .getDataCollection('TestConnection');

  console.log('Admin connection successful!');
  console.log('Collection ID:', collection.id);
  console.log('Permissions:', collection.permissions);

  // Test write access
  const record = await wixClient.items.insert(
    'TestConnection',
    {
      title: 'Admin Write Test',
      description: 'Created using Admin API',
      isActive: true,
    }
  );

  console.log('Write successful!');
  console.log(record);

} catch (error) {
  console.error('Admin test failed:', error.message);
}
