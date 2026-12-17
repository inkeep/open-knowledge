import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import { BrainProviders } from '@/App';
import {
  type Announce,
  AnnounceText,
  LiveAnnouncement,
  useAnnouncement,
} from '@/components/LiveAnnouncement';
import { useDocumentContext } from '@/editor/DocumentContext';
import { showSoleDocument } from '@/editor/page-list-cache';
import type { ReadOnlyRejection } from '@/editor/read-only-document';
import { brainAddressOfRoute, routeOfBrainAddress } from '@/lib/app-route';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { accountQueryPrefix } from '@/lib/data/query-client';
import {
  anchorFromHash,
  canonicalDocRouteHash,
  docPathFromHash,
  hashFromDocPath,
} from '@/lib/doc-hash';
import { pageTitleOf } from '@/lib/listed-entry';
import { useSyncStatus } from '@/presence/use-sync-status';
import { BrainConnecting } from './BrainConnecting';
import { BrainSkeleton } from './BrainSkeleton';
import { BrainUnavailable } from './BrainUnavailable';
import { type FileLocator, fileLocatorOf } from './brain-access';
import { type FileAccess, noteFileState } from './file-access';
import {
  type FileCheckAnswer,
  type FileCheckRefusal,
  type FileConnectionCause,
  type FileConnectionEffect,
  type FileConnectionEvent,
  type FileConnectionLabel,
  type FileConnectionState,
  fileConnectionLabel,
  liveFileConnection,
  stepFileConnection,
} from './file-connection-state';
import {
  type FileConnectionPageTrace,
  openFileConnectionTrace,
  trackFileConnection,
} from './file-connection-telemetry';
import {
  type FileLookupLabel,
  type FileLookupRefusalCause,
  fileLookupHandoff,
  fileLookupLabel,
  fileLookupQueries,
  fileLookupView,
  noFileLookup,
  transitionFileLookup,
} from './file-lookup-state';
import {
  accountApiOf,
  knownSignedInAccount,
  type SignedInAccount,
  workspaceBrainApiOf,
} from './shell-data';
import { shellBrainPath } from './shell-paths';
import { signedInPrincipal } from './signed-in-principal';

function FilePage({ name, children }: { name?: string; children: ReactNode }) {
  return (
    <>
      <title>{name === undefined ? PRODUCT_NAME : `${pageTitleOf(name)} · ${PRODUCT_NAME}`}</title>
      {children}
    </>
  );
}

class AccountChangedError extends Error {}

function isFileRefusal(error: unknown) {
  const { status } = classifyPublicApiError(error);
  return error instanceof AccountChangedError || status === 401 || status === 403 || status === 404;
}

type FileData = {
  locator: FileLocator;
  account: SignedInAccount;
};

function admittedAtEntry({
  brainId,
  documentId,
  documentPath,
  docExt,
  path,
  capabilities,
  principalId,
}: FileAccess): FileData | undefined {
  const account = knownSignedInAccount();
  return account?.id === principalId
    ? { account, locator: { brainId, documentId, documentPath, docExt, path, capabilities } }
    : undefined;
}

function refusalOf(error: unknown): FileCheckRefusal | null {
  if (error instanceof AccountChangedError) return 'account-changed';
  return isFileRefusal(error) ? 'file-refused' : null;
}

async function resolveForAccount(
  principalId: string,
  lookup: Promise<FileData['locator']>,
  signal: AbortSignal,
): Promise<FileData> {
  const [account, locator] = await Promise.allSettled([
    accountApiOf(principalId).me.get(undefined, { signal }),
    lookup,
  ]);
  if (account.status === 'fulfilled' && account.value.id !== principalId)
    throw new AccountChangedError('Account changed');
  if (locator.status === 'rejected' && isFileRefusal(locator.reason)) throw locator.reason;
  if (account.status === 'rejected') throw account.reason;
  if (locator.status === 'rejected') throw locator.reason;
  return { account: account.value, locator: locator.value };
}

export function FileBrainProviders({
  access,
  workspace,
  brain,
  children,
}: {
  access: FileAccess;
  workspace: string;
  brain: string;
  children: ReactNode;
}) {
  const brainPath = shellBrainPath(workspace, brain);
  const href = useRouterState({ select: (state) => state.location.href });
  const route = routeOfBrainAddress(brainPath, new URL(href, window.location.origin));
  const path = docPathFromHash(route);
  const ended = useAccountSessionEnded();
  const [lookup, sendLookup] = useReducer(transitionFileLookup<FileData>, noFileLookup<FileData>());
  const [entered, setEntered] = useState(() => admittedAtEntry(access));
  if (entered !== undefined && entered.locator.path !== path) setEntered(undefined);
  const binding = useRef<{ path: DocumentPath; brainId: string; documentId: string } | null>(
    entered === undefined ? null : entered.locator,
  );
  const router = useRouter();
  const queryKey = [accountQueryPrefix(access.principalId), 'file-view', workspace, brain, path];
  const file = useQuery({
    queryKey,
    initialData:
      fileLookupHandoff(lookup, path) ?? (entered?.locator.path === path ? entered : undefined),
    staleTime: 0,
    refetchOnMount: (query) => query.state.data !== entered || query.state.dataUpdateCount > 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always',
    enabled: fileLookupQueries(path, ended, lookup),
    queryFn: async ({ signal }) => {
      if (path === null) throw new Error('No file selected');
      const admitted = binding.current?.path === path ? binding.current : null;
      binding.current = admitted;
      const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const locating = (
        admitted
          ? accountApiOf(access.principalId).brains.documents.get(
              { brainId: admitted.brainId, documentId: admitted.documentId },
              { signal: boundedSignal },
            )
          : workspaceBrainApiOf(access.principalId, workspace).brains.documents.lookup(
              { brainId: brain, path },
              { signal: boundedSignal },
            )
      ).then(fileLocatorOf);
      return resolveForAccount(access.principalId, locating, boundedSignal)
        .then((data) => {
          if (!signal.aborted && binding.current === admitted)
            binding.current = {
              path,
              brainId: data.locator.brainId,
              documentId: data.locator.documentId,
            };
          return data;
        })
        .catch((error: unknown) => {
          const refusal = signal.aborted ? null : refusalOf(error);
          if (refusal === 'account-changed') sendLookup({ kind: 'account-changed' });
          else if (refusal === 'file-refused') sendLookup({ kind: 'file-refused', name: path });
          throw error;
        });
    },
  });
  const lookupPending = file.fetchStatus !== 'idle';
  const view = fileLookupView({
    name: path,
    ended,
    lookup,
    data: file.data,
    failed: file.errorUpdatedAt > 0,
    fetching: lookupPending,
  });
  const listed =
    view.kind === 'open' && view.data.locator.path === view.name
      ? { path: view.name, documentPath: view.data.locator.documentPath }
      : null;
  const [shown, setShown] = useState(listed);
  if (
    listed !== null &&
    (shown?.path !== listed.path || shown.documentPath !== listed.documentPath)
  )
    setShown(listed);
  function followRename(data: FileData, announce = false) {
    const locator = data.locator;
    sendLookup({
      kind: 'rename-followed',
      from: path ?? locator.path,
      to: locator.path,
      data,
      announce,
    });
    binding.current = {
      path: locator.path,
      brainId: locator.brainId,
      documentId: locator.documentId,
    };
    const anchor = anchorFromHash(routeOfBrainAddress(brainPath, window.location));
    void router.navigate({
      href: brainAddressOfRoute(brainPath, hashFromDocPath(locator.path, anchor)),
      replace: true,
    });
  }
  const followObservedRename = useEffectEvent(followRename);
  const observedRename =
    view.kind === 'open' && !file.isError && view.data.locator.path !== path ? view.data : null;
  useEffect(() => {
    if (observedRename !== null) followObservedRename(observedRename);
  }, [observedRename]);
  const loaded = file.data !== undefined;
  useEffect(() => {
    sendLookup({ kind: 'shown', name: path, loaded });
  }, [path, loaded]);
  useEffect(() => {
    if (file.data?.locator.path !== path) return;
    const canonical = canonicalDocRouteHash(route);
    if (canonical === null || canonical === route) return;
    void router.navigate({ href: brainAddressOfRoute(brainPath, canonical), replace: true });
  }, [file.data, path, route, brainPath, router]);
  const [pageTrace] = useState(openFileConnectionTrace);
  const [lookupTracker] = useState(() =>
    trackFileConnection<FileLookupLabel, 'derived', FileLookupRefusalCause>(
      'lookup',
      'opening',
      pageTrace,
    ),
  );
  const lookupLabel = fileLookupLabel(view);
  const refusedFor = view.kind === 'refused' ? view.cause : null;
  const lookupFailed =
    view.kind === 'refused' || (view.kind === 'could-not-connect' && !view.retryPending);
  useEffect(() => {
    if (!lookupFailed) return;
    noteFileState(brainPath, 'failed');
    return () => noteFileState(brainPath, 'opening');
  }, [brainPath, lookupFailed]);
  useEffect(() => {
    lookupTracker.enter(lookupLabel, 'derived', refusedFor);
  }, [lookupTracker, lookupLabel, refusedFor]);
  switch (view.kind) {
    case 'refused':
      return (
        <FilePage>
          <BrainUnavailable scope="file" reason="refused" />
        </FilePage>
      );
    case 'could-not-connect':
      return (
        <FilePage>
          <BrainUnavailable
            scope="file"
            reason="could-not-connect"
            retryPending={view.retryPending}
            onRetry={(source) => {
              if (lookupPending) return;
              if (source === 'manual') sendLookup({ kind: 'retry-requested', name: view.name });
              void file.refetch().then((result) => {
                if (result.isError) sendLookup({ kind: 'retry-failed', name: view.name });
              });
            }}
          />
        </FilePage>
      );
    case 'opening':
      return (
        <FilePage>
          <BrainSkeleton />
        </FilePage>
      );
    case 'open':
      return (
        <LiveFileBrain
          brainPath={brainPath}
          key={`${access.principalId}/${view.data.locator.brainId}/${view.data.locator.documentId}/${view.name}`}
          access={{
            brainId: view.data.locator.brainId,
            documentId: view.data.locator.documentId,
            path: view.data.locator.path,
            docExt: view.data.locator.docExt,
            documentPath:
              shown?.path === view.name ? shown.documentPath : view.data.locator.documentPath,
            capabilities: view.data.locator.capabilities,
            kind: 'file',
            workspaceId: workspace,
            principalId: access.principalId,
          }}
          path={view.name}
          documentPath={view.data.locator.path === view.name ? view.data.locator.path : null}
          account={view.data.account}
          onRename={followRename}
          announceArrival={view.announceArrival}
          pageTrace={pageTrace}
        >
          {children}
        </LiveFileBrain>
      );
  }
}

function FileShownNote({ brainPath, documentPath }: { brainPath: string; documentPath: string }) {
  const { activePath, activeProvider } = useDocumentContext();
  const sync = useSyncStatus(activeProvider);
  const active = activePath === documentPath;
  const [syncedDoc, setSyncedDoc] = useState<string | null>(null);
  if (active && sync === 'synced' && syncedDoc !== documentPath) setSyncedDoc(documentPath);
  const shown = active && syncedDoc === documentPath;
  useEffect(() => {
    if (!shown) return;
    noteFileState(brainPath, 'shown');
    return () => noteFileState(brainPath, 'opening');
  }, [brainPath, shown]);
  return null;
}

function FileArrivalAnnouncement({
  documentPath,
  announce,
}: {
  documentPath: string;
  announce: Announce;
}) {
  const { t } = useLingui();
  const { activePath, activeProvider } = useDocumentContext();
  const sync = useSyncStatus(activeProvider);
  if (activePath !== documentPath || sync !== 'synced') return null;
  return <AnnounceText text={t`Opened ${documentPath.split('/').at(-1)}`} announce={announce} />;
}

function createFileConnection(options: {
  readonly access: FileAccess;
  readonly path: string;
  readonly initial: FileConnectionState;
  readonly pageTrace: FileConnectionPageTrace;
  readonly render: (state: FileConnectionState) => void;
  readonly clearAnnouncement: () => void;
  readonly followRename: (data: FileData, announce: boolean) => void;
}) {
  const { access, path } = options;
  let state = options.initial;
  let active = true;
  let pending: {
    readonly generation: number;
    readonly answer: Promise<FileCheckAnswer<FileData>>;
  } | null = null;
  const tracker = trackFileConnection<
    FileConnectionLabel,
    FileConnectionEvent<FileData>['kind'],
    FileConnectionCause
  >('live', fileConnectionLabel(state), options.pageTrace);
  const readFile = (): Promise<FileData> => {
    const signal = AbortSignal.timeout(10_000);
    return resolveForAccount(
      access.principalId,
      accountApiOf(access.principalId)
        .brains.documents.get(
          { brainId: access.brainId, documentId: access.documentId },
          { signal },
        )
        .then(fileLocatorOf),
      signal,
    );
  };
  const renamedFrom = (data: FileData): FileData | null =>
    data.locator.path === path ? null : data;
  const checkFile = (): Promise<FileCheckAnswer<FileData>> =>
    readFile().then(
      (data): FileCheckAnswer<FileData> => ({ kind: 'allowed', renamedTo: renamedFrom(data) }),
      (error: unknown): FileCheckAnswer<FileData> => {
        const cause = refusalOf(error);
        return cause === null ? { kind: 'could-not-connect' } : { kind: 'refused', cause };
      },
    );
  const revalidate = (generation: number): Promise<FileCheckAnswer<FileData>> => {
    if (pending !== null && pending.generation === generation) return pending.answer;
    const answer = checkFile().finally(() => {
      if (pending?.answer === answer) pending = null;
    });
    pending = { generation, answer };
    return answer;
  };
  const dispatch = (event: FileConnectionEvent<FileData>): FileConnectionEffect<FileData> => {
    if (!active) return { kind: 'none' };
    const step = stepFileConnection(state, event);
    if (step.state !== state) {
      state = step.state;
      if (state.kind === 'unavailable') options.clearAnnouncement();
      tracker.enter(
        fileConnectionLabel(state),
        event.kind,
        state.kind === 'unavailable' ? state.cause : null,
      );
      options.render(state);
    }
    if (step.effect.kind === 'follow-rename')
      options.followRename(step.effect.target, step.effect.announce);
    return step.effect;
  };
  const perform = (event: FileConnectionEvent<FileData>): Promise<void> | undefined => {
    const effect = dispatch(event);
    if (effect.kind !== 'check') return undefined;
    if (effect.trigger !== 'retry') void recheckBrainAccess();
    return revalidate(effect.generation).then((answer) => {
      dispatch({ kind: 'checked', trigger: effect.trigger, generation: effect.generation, answer });
    });
  };
  return {
    attach: () => {
      active = true;
    },
    detach: () => {
      active = false;
    },
    onRejected: (rejection: ReadOnlyRejection) => perform({ kind: 'rejected', rejection }),
    onDisconnected: () => perform({ kind: 'disconnected' }),
    onRenameRedirect: (documentPath: string) => {
      if (!active || documentPath === access.documentPath) return;
      void checkFile().then((answer) => {
        dispatch({ kind: 'rename-observed', answer });
      });
    },
    retry: (source: 'manual' | 'reconnect') => perform({ kind: 'retry-requested', source }),
    arrivalAnnounced: () => {
      dispatch({ kind: 'arrival-announced' });
    },
  };
}

function LiveFileBrain({
  brainPath,
  access,
  path,
  documentPath,
  account,
  onRename,
  announceArrival,
  pageTrace,
  children,
}: {
  brainPath: string;
  access: FileAccess;
  path: string;
  documentPath: DocumentPath | null;
  onRename: (data: FileData, announce?: boolean) => void;
  announceArrival: boolean;
  pageTrace: FileConnectionPageTrace;
  account: FileData['account'];
  children: ReactNode;
}) {
  const [announcement, announce] = useAnnouncement();
  const [initial] = useState(() => liveFileConnection(announceArrival));
  const [connection, setConnection] = useState(initial);
  const failed = connection.kind === 'unavailable' && connection.retry === null;
  useEffect(() => {
    if (!failed) return;
    noteFileState(brainPath, 'failed');
    return () => noteFileState(brainPath, 'opening');
  }, [brainPath, failed]);
  const [controller] = useState(() =>
    createFileConnection({
      access,
      path,
      initial,
      pageTrace,
      render: setConnection,
      clearAnnouncement: () => announce(''),
      followRename: onRename,
    }),
  );
  useEffect(() => {
    controller.attach();
    return controller.detach;
  }, [controller]);
  useEffect(() => {
    if (documentPath === null) return;
    return showSoleDocument(documentPath);
  }, [documentPath]);
  const [principal] = useState(() => signedInPrincipal(account, new Date().toISOString()));
  const collaborationUrl = new URL(
    `/v1/brains/${access.brainId}/collab`,
    configuredClients().cloudServer,
  );
  collaborationUrl.protocol = collaborationUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  collaborationUrl.searchParams.set('documentId', access.documentId);
  return (
    <FilePage name={connection.kind === 'live' ? access.documentPath : undefined}>
      <LiveAnnouncement
        announcement={connection.kind === 'live' ? announcement : null}
        slot="file-retry-status"
      />
      {connection.kind === 'unavailable' ? (
        <BrainUnavailable
          scope="file"
          reason={connection.failure}
          onRetry={controller.retry}
          retryPending={connection.retry !== null}
        />
      ) : (
        <BrainProviders
          file={{
            ...access,
            collaborationUrl: collaborationUrl.href,
            principal,
            onRejected: controller.onRejected,
            onDisconnected: controller.onDisconnected,
            onRenameRedirect: controller.onRenameRedirect,
          }}
          connecting={<BrainConnecting />}
        >
          <FileShownNote brainPath={brainPath} documentPath={access.documentPath} />
          {connection.announceArrival ? (
            <FileArrivalAnnouncement
              documentPath={access.documentPath}
              announce={(text) => {
                announce(text);
                controller.arrivalAnnounced();
              }}
            />
          ) : null}
          {children}
        </BrainProviders>
      )}
    </FilePage>
  );
}
