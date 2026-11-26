
import { createClient, OAuthStrategy } from '@wix/sdk';
import { items } from '@wix/data';

const wixClient = createClient({
  modules: { items },
  auth: OAuthStrategy({
    clientId: 'bf6de309-e15e-482d-b14e-68389ae738c5',
  }),
});

try {
  const result = await wixClient.items.insert(
    'TestConnection',
    {
      title: 'External Write Test',
      description: 'Record created from VS Code',
      isActive: true,
    }
  );

  console.log('Record inserted successfully!');
  console.log(result);

} catch (error) {
  console.error('Write test failed:', error);
}
