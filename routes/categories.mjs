import { marketplaceApiHandler } from '../api-utils.mjs';
import { serializeCategory } from '../api-serializers.mjs';
import { createWixAdminClient } from '../wix-admin.mjs';

export default marketplaceApiHandler(['GET'], async () => {
  const client = createWixAdminClient();
  const result = await client.items
    .query('Categories')
    .eq('isActive', true)
    .limit(1000)
    .find({ consistentRead: true });

  return { data: (result.items ?? []).map(serializeCategory) };
});
