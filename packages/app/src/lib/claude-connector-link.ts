import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';

export function claudeConnectorInstallUrl(mcpUrl: string): string {
  const url = new URL('https://claude.ai/customize/connectors');
  url.searchParams.set('modal', 'add-custom-connector');
  url.searchParams.set('connectorName', PRODUCT_NAME);
  url.searchParams.set('connectorUrl', mcpUrl);
  return url.href;
}
