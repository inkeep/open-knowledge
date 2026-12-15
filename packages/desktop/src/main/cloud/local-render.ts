import { randomBytes } from 'node:crypto';
import { type HostNameRules, hostNameRulesOf } from '@inkeep/openknowledge-core/asset-naming';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudLocalRender,
  CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type BrainIdentity, type BrainKey, brainKey } from '@inkeep/openknowledge-core/names';
import type {
  AssetRoot,
  AssetRootKind,
  FolderLocalCopy,
} from '@inkeep/openknowledge-daemon/bindings';
import {
  type ContainedFile,
  type ContainedOpen,
  openContainedFile,
} from '@inkeep/openknowledge-daemon/containment';
import { accountIdFor, type SignedInAccount } from '../endpoint-client/account-read.ts';
import {
  CLOUD_RENDER_SCHEME,
  isLocallyRenderable,
  type LocalAssetSchemeDeps,
  renderSchemeUrl,
  type SyncedCopy,
  sha256OfContainedFile,
} from './render-scheme.ts';
import { showsUnder } from './shown-cloud-windows.ts';

const DIGESTS_KEPT = 256;
const CHANGE_CLOCK_SLACK_NS = 2_000_000_000n;

function newRenderToken(): string {
  return randomBytes(16).toString('hex');
}

function syncedCopyOf(copy: FolderLocalCopy): SyncedCopy {
  return copy.state === 'settled'
    ? { kind: 'settled', sha256: copy.sha256, etag: copy.etag }
    : { kind: 'pending' };
}

function rootsOfKind(roots: readonly AssetRoot[], kind: AssetRootKind): readonly AssetRoot[] {
  return roots.filter((root) => root.kind === kind);
}

function wallClockNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function createDigests(): (file: ContainedFile) => Promise<string> {
  const kept = new Map<string, { digest: string; hashedAtNs: bigint }>();
  return async (file) => {
    const stats = await file.handle.stat({ bigint: true });
    const key = [file.absPath, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join('\0');
    const known = kept.get(key);
    kept.delete(key);
    if (known !== undefined && stats.ctimeNs + CHANGE_CLOCK_SLACK_NS < known.hashedAtNs) {
      kept.set(key, known);
      return known.digest;
    }
    const hashedAtNs = wallClockNs();
    const digest = await sha256OfContainedFile(file);
    kept.set(key, { digest, hashedAtNs });
    if (kept.size > DIGESTS_KEPT) kept.delete(kept.keys().next().value as string);
    return digest;
  };
}

interface LocalFileSources {
  readonly pendingDrops: (brainUrl: string, roots: readonly AssetRoot[]) => readonly string[];
  readonly localCopies: (brainUrl: string) => Promise<readonly FolderLocalCopy[]>;
}

async function localFilesOf(
  sources: LocalFileSources,
  brainUrl: string,
  roots: readonly AssetRoot[],
  token: string,
): Promise<CloudLocalRenderFile[]> {
  const staging = rootsOfKind(roots, 'staging');
  const folder = rootsOfKind(roots, 'folder');
  const staged = staging.length === 0 ? [] : sources.pendingDrops(brainUrl, staging);
  const synced =
    folder.length === 0
      ? []
      : [
          ...(await sources.localCopies(brainUrl)).map((copy) => copy.relPath),
          ...sources.pendingDrops(brainUrl, folder),
        ];
  const file = (root: AssetRootKind, path: string): CloudLocalRenderFile => ({
    path,
    root,
    url: renderSchemeUrl(token, root, path),
  });
  return [
    ...[...new Set(staged)].map((path) => file('staging', path)),
    ...[...new Set(synced)].map((path) => file('folder', path)),
  ].filter((entry) => isLocallyRenderable(entry.path));
}

export type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export interface WindowCloudBrain {
  readonly brain: CloudBrainIdentity;
  readonly reportedAccountId: string | null;
}

export interface LocalAssetGrantDeps extends LocalFileSources {
  readonly shownBrain: (webContentsId: number) => WindowCloudBrain | null;
  readonly account: () => SignedInAccount;
  readonly roots: (brainUrl: string, accountId: string) => readonly AssetRoot[];
  readonly localCopy: (brainUrl: string, relPath: string) => Promise<FolderLocalCopy | null>;
  readonly openContained?: (root: string, relPath: string) => Promise<ContainedOpen>;
  readonly newToken?: () => string;
  readonly hostNameRules?: HostNameRules;
}

export interface LocalAssetGrants {
  readonly scheme: LocalAssetSchemeDeps;
  forWindow(webContentsId: number): Promise<CloudLocalRender | null>;
  recheck(): void;
}

interface AssetGrant {
  readonly token: string;
  readonly webContentsId: number;
  readonly brain: CloudBrainIdentity;
  readonly key: BrainKey;
  readonly projectUrl: string;
  readonly accountId: string;
}

type GrantStanding = 'live' | 'unconfirmed' | 'ended';

export function createLocalAssetGrants(deps: LocalAssetGrantDeps): LocalAssetGrants {
  const byToken = new Map<string, AssetGrant>();
  const byWindow = new Map<number, AssetGrant>();
  const newToken = deps.newToken ?? newRenderToken;

  function drop(grant: AssetGrant): void {
    byToken.delete(grant.token);
    byWindow.delete(grant.webContentsId);
  }

  function standing(grant: AssetGrant): GrantStanding {
    const shown = deps.shownBrain(grant.webContentsId);
    if (shown === null || brainKey(shown.brain) !== grant.key) return 'ended';
    if (!showsUnder(shown, grant.accountId)) return 'ended';
    const account = deps.account();
    if (account.status === 'unknown') return 'unconfirmed';
    return accountIdFor(account, grant.projectUrl) === grant.accountId ? 'live' : 'ended';
  }

  function liveGrant(token: string): AssetGrant | null {
    const grant = byToken.get(token);
    if (grant === undefined) return null;
    const now = standing(grant);
    if (now === 'ended') drop(grant);
    return now === 'live' ? grant : null;
  }

  function endEnded(): void {
    for (const grant of byToken.values()) if (standing(grant) === 'ended') drop(grant);
  }

  function grantFor(webContentsId: number): AssetGrant | null {
    endEnded();
    const held = byWindow.get(webContentsId);
    if (held !== undefined) return held;
    const shown = deps.shownBrain(webContentsId);
    if (shown === null) return null;
    const brainUrl = cloudBrainBaseUrl(shown.brain.server, shown.brain.brainId);
    const accountId = accountIdFor(deps.account(), brainUrl);
    if (accountId === null || !showsUnder(shown, accountId)) return null;
    const grant: AssetGrant = {
      token: newToken(),
      webContentsId,
      brain: shown.brain,
      key: brainKey(shown.brain),
      projectUrl: brainUrl,
      accountId,
    };
    byToken.set(grant.token, grant);
    byWindow.set(webContentsId, grant);
    return grant;
  }

  function rootsOf(grant: AssetGrant): readonly AssetRoot[] {
    return deps.roots(grant.projectUrl, grant.accountId);
  }

  const scheme: LocalAssetSchemeDeps = {
    isLive: (token) => liveGrant(token) !== null,
    rootOf: (token, kind) => {
      const grant = liveGrant(token);
      return grant === null ? null : (rootsOfKind(rootsOf(grant), kind)[0]?.folder ?? null);
    },
    syncedCopyOf: async (token, relPath) => {
      const grant = liveGrant(token);
      if (grant === null) return null;
      const copy = await deps.localCopy(grant.projectUrl, relPath);
      if (copy !== null) return syncedCopyOf(copy);
      const folder = rootsOfKind(rootsOf(grant), 'folder');
      return deps.pendingDrops(grant.projectUrl, folder).includes(relPath)
        ? { kind: 'pending' }
        : null;
    },
    openContained: deps.openContained ?? openContainedFile,
    digestOf: createDigests(),
    hostNameRules: deps.hostNameRules ?? hostNameRulesOf(process.platform),
  };

  return {
    scheme,
    async forWindow(webContentsId) {
      const grant = grantFor(webContentsId);
      if (grant === null) return null;
      const files = await localFilesOf(deps, grant.projectUrl, rootsOf(grant), grant.token);
      return { prefix: `${CLOUD_RENDER_SCHEME}://${grant.token}/`, files };
    },
    recheck: endEnded,
  };
}
