import { type LocalIdentity, LocalIdentitySchema } from '@inkeep/openknowledge-core/config-api';
import {
  brainBootstrapPath,
  brainCapabilities,
  type CloudBrain,
} from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { principalCreatedAtOf } from '@inkeep/openknowledge-core/schemas/api';
import { knownSignedInAccount, type SignedInAccount } from '@/cloud-web/shell-data';
import { signedInPrincipal } from '@/cloud-web/signed-in-principal';
import { bootstrapRequestPath } from './brain-bootstrap';
import {
  type BrainAccess,
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  getBrowserBrainPrincipal,
  isCloudHost,
  publicApiBrainId,
} from './brain-capabilities';
import { getShownBrain, registerBrainScopeReset } from './brain-scope';
import { clients } from './data/clients/installed-clients';
import { connectPublicApi, publicApiFetch } from './public-api-client';

const LOCAL_IDENTITY_READ_TIMEOUT_MS = 30_000;

export class LocalIdentityReadError extends Error {
  readonly kind: 'http' | 'malformed';
  readonly status: number | null;

  constructor(kind: 'http' | 'malformed', status: number | null = null) {
    super('Local identity unavailable');
    this.kind = kind;
    this.status = status;
    this.name = 'LocalIdentityReadError';
  }
}

export function cloudBrainPrincipal(
  account: Pick<SignedInAccount, 'userId' | 'name' | 'email' | 'image'>,
  brain: Pick<CloudBrain, 'status' | 'capabilities'>,
): Principal | null {
  if (brain.status !== 'ready') return null;
  return {
    ...signedInPrincipal(account, new Date().toISOString()),
    capabilities: brain.capabilities,
  };
}

const LOCAL_ACCESS = brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false });

export function localBrainPrincipal(identity: LocalIdentity): Principal {
  return {
    id: identity.id,
    displayName: identity.displayName,
    displayEmail: identity.displayEmail,
    display_name: identity.displayName,
    display_email: identity.displayEmail,
    source: identity.source,
    createdAt: principalCreatedAtOf(''),
    ...LOCAL_ACCESS,
  };
}

export async function readLocalBrainPrincipal(signal?: AbortSignal): Promise<Principal> {
  const shown = getShownBrain();
  const transport =
    shown?.kind === 'local' ? clients().thisComputer?.brain(shown.brain).transport : undefined;
  const timeout = AbortSignal.timeout(LOCAL_IDENTITY_READ_TIMEOUT_MS);
  const init = {
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    headers: { Accept: 'application/json' },
  };
  const response =
    shown?.kind === 'lone-file'
      ? await fetch(new URL(brainBootstrapPath('local'), shown.server), {
          ...init,
          credentials: 'omit',
        })
      : transport === undefined
        ? await publicApiFetch('project')(bootstrapRequestPath(), init)
        : await transport.fetch(`${transport.origin}${brainBootstrapPath('local')}`, init);
  if (!response.ok) throw new LocalIdentityReadError('http', response.status);
  const body: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw new LocalIdentityReadError('malformed');
    throw error;
  });
  const identity = LocalIdentitySchema.safeParse(
    typeof body === 'object' && body !== null ? Reflect.get(body, 'localIdentity') : undefined,
  );
  if (!identity.success) throw new LocalIdentityReadError('malformed');
  return localBrainPrincipal(identity.data);
}

export async function readCloudBrainPrincipal(signal?: AbortSignal): Promise<Principal | null> {
  const brainId = publicApiBrainId();
  const api = await connectPublicApi({ validation: 'full', cache: 'no-store' });
  if (brainId === null || api === undefined) throw new Error('Project identity unavailable');
  const bound = getBrowserBrainPrincipal();
  const [account, brain] = await Promise.all([
    bound === null ? (knownSignedInAccount() ?? api.me.get(undefined, { signal })) : null,
    api.brains.get({ brainId }, { signal }),
  ]);
  if (brain.kind !== 'cloud' || brain.status !== 'ready') return null;
  if (account !== null) return cloudBrainPrincipal(account, brain);
  return bound === null ? null : { ...bound, capabilities: brain.capabilities };
}

let latestRead: Promise<BrainAccess> | null = null;

export function refreshBrowserBrainAccess(): Promise<BrainAccess> {
  if (!isCloudHost()) return Promise.resolve(getBrowserBrainAccess());
  const read: Promise<BrainAccess> = rereadBrainPrincipal().then((principal) => {
    if (latestRead !== read) return latestRead ?? getBrowserBrainAccess();
    if (principal !== null) bindBrowserBrainPrincipal(principal);
    return getBrowserBrainAccess();
  });
  latestRead = read;
  return read;
}

async function rereadBrainPrincipal(): Promise<Principal | null> {
  try {
    return await readCloudBrainPrincipal();
  } catch (error) {
    console.warn('[brain-access] could not re-read brain access', {
      name: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

registerBrainScopeReset(() => {
  latestRead = null;
});
