import {
  classifyPublicApiError,
  type PublicApiClient,
  type PublicApiClientOptions,
  type PublicApiErrorSource,
} from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { brainCapabilities } from '@/lib/brain-capabilities';
import {
  type BrainBrainPin,
  connectBrainPublicApi,
  resolveBrainBrainPin,
} from '@/lib/public-api-client';
import type { PublicApiCall } from '@/lib/public-api-failure';
import { registerBrainScopeReset } from './brain-scope';
import { presentedPendingBrain } from './pending-brain-presentation';

type BrainApiUnavailableReason =
  | 'no-project-id'
  | 'no-client'
  | 'server-outdated'
  | 'brain-setting-up';

type MissingBrainApiReason = Exclude<
  BrainApiUnavailableReason,
  'server-outdated' | 'brain-setting-up'
>;

const UNAVAILABLE_MESSAGES: Readonly<Record<BrainApiUnavailableReason, string>> = {
  'no-project-id': 'No project id is known for the project API',
  'no-client': 'No project API client is available in this window',
  'server-outdated': "This project's server does not serve the project API",
  'brain-setting-up': 'The Brain is still being set up, so its server is not asked yet',
};

export class BrainApiUnavailableError extends Error {
  readonly reason: BrainApiUnavailableReason;

  constructor(reason: BrainApiUnavailableReason, options?: ErrorOptions) {
    super(UNAVAILABLE_MESSAGES[reason], options);
    this.name = 'ProjectApiUnavailableError';
    this.reason = reason;
  }
}

interface ServerWithoutBrainApiEvidence {
  readonly procedure: string;
  readonly source: PublicApiErrorSource;
  readonly status: number;
}

const loggedMissingReasons = new Set<MissingBrainApiReason>();
let serverOutdatedReported = false;
const serverOutdatedListeners = new Set<() => void>();

function missingBrainApi(
  reason: MissingBrainApiReason,
  options?: ErrorOptions,
): BrainApiUnavailableError {
  if (!loggedMissingReasons.has(reason)) {
    loggedMissingReasons.add(reason);
    console.warn(JSON.stringify({ event: 'brain-api-unavailable', reason }));
  }
  return new BrainApiUnavailableError(reason, options);
}

export async function requirePublicApiClient(
  connect: () => Promise<PublicApiClient | undefined>,
): Promise<PublicApiClient> {
  const api = await connect();
  if (api === undefined) throw missingBrainApi('no-client');
  loggedMissingReasons.clear();
  return api;
}

export interface BrainApiConnection {
  readonly brainId: string;
  readonly api: PublicApiClient;
}

type BrainApiConnectOptions = {
  readonly closingPage?: boolean;
  readonly beforeSend?: () => void;
  readonly observe?: (response: Response) => void;
} & BrainBrainPin;

export async function connectBrainApi(
  validation: PublicApiClientOptions['validation'],
  options: BrainApiConnectOptions = {},
): Promise<BrainApiConnection> {
  if (options.readBinding === undefined && presentedPendingBrain() !== null)
    throw new BrainApiUnavailableError('brain-setting-up');
  const { brainId } = resolveBrainBrainPin(options);
  if (brainId === null) throw missingBrainApi('no-project-id');
  const api = await requirePublicApiClient(() => connectBrainPublicApi({ ...options, validation }));
  return { brainId, api };
}

function serverWithoutBrainApiEvidence(
  procedure: string,
  brainId: string,
  error: unknown,
): ServerWithoutBrainApiEvidence | null {
  if (brainId !== LOCAL_BRAIN_ALIAS || !brainCapabilities().restartServer) return null;
  const { source, status } = classifyPublicApiError(error);
  if (source !== 'gateway' || status === undefined) return null;
  if (status !== 404 && (status < 200 || status >= 300)) return null;
  return { procedure, source, status };
}

export function reportServerWithoutBrainApi(evidence: ServerWithoutBrainApiEvidence): void {
  if (serverOutdatedReported) return;
  serverOutdatedReported = true;
  console.warn(JSON.stringify({ event: 'brain-api-server-outdated', ...evidence }));
  for (const listener of serverOutdatedListeners) listener();
}

export function onServerWithoutBrainApi(listener: () => void): () => void {
  serverOutdatedListeners.add(listener);
  return () => {
    serverOutdatedListeners.delete(listener);
  };
}

export function resetBrainApiReportsForTests(): void {
  serverOutdatedReported = false;
  loggedMissingReasons.clear();
}

export async function callBrainApi<Procedure, T>(
  call: PublicApiCall<Procedure>,
  { brainId, api }: BrainApiConnection,
  run: (procedure: Procedure, brainId: string) => Promise<T>,
): Promise<T> {
  try {
    return await run(call.select(api), brainId);
  } catch (error) {
    const evidence = serverWithoutBrainApiEvidence(call.procedure, brainId, error);
    if (evidence === null) throw error;
    reportServerWithoutBrainApi(evidence);
    throw new BrainApiUnavailableError('server-outdated', { cause: error });
  }
}

registerBrainScopeReset(() => {
  serverOutdatedReported = false;
  loggedMissingReasons.clear();
});
