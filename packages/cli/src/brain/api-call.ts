import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { cloudApiClientOutdatedMessage } from '@inkeep/openknowledge-core/cloud-constants';
import { ClientOutdatedRefusalSchema } from '@inkeep/openknowledge-core/public-api';
import { type CallToolResult, toolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  callApiProcedure,
  type FederatedApiCall,
  runApiToolOperation,
} from '@inkeep/openknowledge-server/brain-mcp';
import { cloudAppVersionHeaders } from './app-version.ts';
import { brainCliUpdateAdvice } from './running-product.ts';

function withUpdateAdvice(result: CallToolResult): CallToolResult {
  const content: unknown = result.structuredContent;
  const error =
    typeof content === 'object' && content !== null && 'error' in content
      ? content.error
      : undefined;
  if (typeof error !== 'object' || error === null) return result;
  const outdated = ClientOutdatedRefusalSchema.safeParse('data' in error ? error.data : undefined);
  if (!outdated.success) return result;
  const { appVersion, minAppVersion } = outdated.data;
  return toolResult({
    error: {
      ...error,
      code: 'client-outdated',
      message: cloudApiClientOutdatedMessage(appVersion, minAppVersion, brainCliUpdateAdvice()),
    },
  });
}

export async function callCloudApiTool(
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  target: {
    readonly resource: string;
    readonly brainId: string | undefined;
    readonly token: string;
    readonly headers: Record<string, string>;
    readonly fetch: typeof fetch;
    readonly refused: () => CallToolResult;
    readonly unsent: (error: unknown) => CallToolResult | undefined;
  },
): Promise<CallToolResult> {
  let refusal: (() => CallToolResult) | undefined;
  const send: typeof fetch = async (input, init) => {
    try {
      const response = await target.fetch(input, init);
      if (response.status === 401) refusal = target.refused;
      return response;
    } catch (error) {
      const unsent = target.unsent(error);
      if (unsent !== undefined) refusal = () => unsent;
      throw error;
    }
  };
  const origin = new URL(target.resource).origin;
  const call = (request: FederatedApiCall) =>
    callApiProcedure(request, {
      connection: 'relay',
      origin,
      ...(target.brainId === undefined
        ? { source: 'direct-account' }
        : { source: 'direct-brain', basePath: canonicalCloudBrainPath(target.brainId) }),
      token: () => target.token,
      headers: { ...target.headers, ...cloudAppVersionHeaders() },
      fetch: send,
    });
  const result = await runApiToolOperation(tool, args, target.brainId, call, signal);
  return refusal?.() ?? withUpdateAdvice(result);
}
