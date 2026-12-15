import { type CallToolResult, toolError } from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedDeviceSettings } from '@inkeep/openknowledge-server/brain-mcp';

export async function installDeviceSettings(
  installKind: 'app' | 'cli',
): Promise<FederatedDeviceSettings | undefined> {
  if (installKind !== 'app') return undefined;
  const { deviceSettingsTool } = await import(
    '@inkeep/openknowledge-server/brain-mcp-device-settings'
  );
  return deviceSettingsTool();
}

export function deviceGatewayUnavailable(cause: string, retryable = true): CallToolResult {
  return toolError(
    'gateway-unavailable',
    `The settings kept on this computer could not be read or changed. ${cause}`,
    retryable,
  );
}

export function deviceRequestInterrupted(readOnly: boolean): CallToolResult {
  return toolError(
    'local-request-interrupted',
    readOnly
      ? 'The connection ended before this computer’s settings could be read. Nothing was changed, and the call was not sent again.'
      : 'The connection ended before it was known whether this computer’s settings change was saved. The change may already be saved, and it was not sent again.',
    false,
  );
}
