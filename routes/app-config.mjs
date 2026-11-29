import { apiHandler } from '../api-utils.mjs';
import { getAppConfig } from '../app-config.mjs';

export function createAppConfigHandler({ readConfig = getAppConfig } = {}) {
  return apiHandler(['GET'], async () => ({ data: await readConfig() }));
}

export default createAppConfigHandler();
