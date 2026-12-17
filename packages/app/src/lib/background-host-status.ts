import type {
  BackgroundHostAddresses,
  BackgroundHostIconPlace,
  BackgroundHostStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { StartAtLogin, StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError, decodeRefusal } from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ThisComputerClients } from './data/clients/clients';
import { clients } from './data/clients/installed-clients';
import { refreshReads } from './data/query-client';
import { DEVICE_ROOT } from './data/query-roots';
import { isolatePath } from './path-utils';

function bridge() {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud?.backgroundHost;
}

export function hasBackgroundHost(): boolean {
  return bridge() !== undefined;
}

export function backgroundHostCouldNotStartNotice(): string {
  return t`Folder sync and AI tools aren't running`;
}

export function backgroundHostSafetyMessage(logPath: string | null | undefined): MessageDescriptor {
  if (!logPath) return msg`Don't force OpenKnowledge to quit, which can lose unsaved edits.`;
  return msg`Don't force OpenKnowledge to quit, which can lose unsaved edits. Check the log at ${logPath}.`;
}

export function backgroundHostSafetyNotice(path: string | null | undefined): string {
  return t(backgroundHostSafetyMessage(path ? isolatePath(path) : path));
}

export function cloudSignInFailedNotice(): string {
  return t`Couldn't log in to OpenKnowledge. Try again.`;
}

export function useBackgroundHostStatus(): BackgroundHostStatus | null {
  return useBackgroundHostStatusRead().status;
}

export function useBackgroundHostStatusRead(): {
  readonly status: BackgroundHostStatus | null;
  readonly answered: boolean;
} {
  const [read, setRead] = useState<{
    readonly status: BackgroundHostStatus | null;
    readonly answered: boolean;
  }>({ status: null, answered: false });
  useEffect(() => {
    const host = bridge();
    if (!host) return;
    let live = true;
    void host
      .status()
      .then((current) => {
        if (live) setRead({ status: current, answered: true });
      })
      .catch(() => {
        if (live) setRead((known) => ({ ...known, answered: true }));
      });
    const unsubscribe = host.onStatus((next) => setRead({ status: next, answered: true }));
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);
  return read;
}

export function useBackgroundHostIconPlaceRead(): BackgroundHostIconPlace | null | undefined {
  const [place, setPlace] = useState<BackgroundHostIconPlace | null | undefined>(() =>
    bridge() ? undefined : null,
  );
  useEffect(() => {
    const host = bridge();
    if (!host) return;
    let live = true;
    void host
      .iconPlace()
      .catch(() => null)
      .then((current) => {
        if (live) setPlace(current);
      });
    return () => {
      live = false;
    };
  }, []);
  return place;
}

export function useBackgroundHostIconPlace(): BackgroundHostIconPlace | null {
  return useBackgroundHostIconPlaceRead() ?? null;
}

export async function startBackgroundHost(): Promise<BackgroundHostStatus | null> {
  return (await bridge()?.start()) ?? null;
}

export async function showBackgroundHostLog(): Promise<void> {
  await bridge()?.showLog();
}

export function useBackgroundHostAddresses(
  status: BackgroundHostStatus | null,
): BackgroundHostAddresses | null {
  const [addresses, setAddresses] = useState<BackgroundHostAddresses | null>(null);
  useEffect(() => {
    const host = bridge();
    if (!host || status === null) return;
    let live = true;
    void host
      .addresses()
      .then((current) => {
        if (live) setAddresses(current);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [status]);
  return addresses;
}

const START_AT_LOGIN_KEY = [DEVICE_ROOT, 'start-at-login'] as const;

function noComputer(): () => void {
  return () => {};
}

export function useStartAtLoginComputer(): ThisComputerClients | null | undefined {
  const computer = clients().thisComputer;
  return useSyncExternalStore(computer?.startAtLoginOffered.subscribe ?? noComputer, () => {
    if (computer === null) return null;
    const offered = computer.startAtLoginOffered.current();
    return offered === undefined ? undefined : offered ? computer : null;
  });
}

export interface StartAtLoginRead {
  readonly loaded: boolean;
  readonly answer: StartAtLogin | null;
}

export function useStartAtLogin(computer: ThisComputerClients): StartAtLoginRead {
  const { signals } = clients();
  const queries = useQueryClient();
  const query = useQuery({
    queryKey: START_AT_LOGIN_KEY,
    queryFn: ({ signal }) => computer.api.device.startAtLogin.get(undefined, { signal }),
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    retry: false,
  });
  useEffect(
    () =>
      signals.subscribe((signal) => {
        if (signal === 'settings' || signal === 'resync')
          refreshReads(queries, [START_AT_LOGIN_KEY]);
      }),
    [signals, queries],
  );
  return {
    loaded: query.isFetchedAfterMount,
    answer: query.status === 'success' ? query.data : null,
  };
}

export type StartAtLoginRefusal = 'icon_off' | 'system_refused';

export type StartAtLoginChangeOutcome =
  | { readonly kind: 'changed'; readonly held: boolean }
  | { readonly kind: 'refused'; readonly reason: StartAtLoginRefusal }
  | { readonly kind: 'unconfirmed' };

function refusalOf(error: unknown): StartAtLoginRefusal | null {
  const classified = classifyPublicApiError(error);
  if (classified.source !== 'api' || classified.kind !== 'conflict' || !classified.defined)
    return null;
  const { reason } = decodeRefusal(classified.data);
  return reason === 'icon_off' || reason === 'system_refused' ? reason : null;
}

function holdsChoice(answer: StartAtLogin, chosen: StartAtLoginChoice): boolean {
  if (answer.chosen !== chosen) return false;
  return chosen === 'off'
    ? answer.system === 'not_registered'
    : answer.system === 'registered' || answer.system === 'needs_approval';
}

export function useChangeStartAtLogin(
  computer: ThisComputerClients,
): (chosen: StartAtLoginChoice) => Promise<StartAtLoginChangeOutcome> {
  const queries = useQueryClient();
  return async (chosen) => {
    let answer: StartAtLogin;
    try {
      answer = await computer.api.device.startAtLogin.replace({ chosen });
    } catch (error) {
      const reason = refusalOf(error);
      if (reason !== null) return { kind: 'refused', reason };
      await queries.refetchQueries({ queryKey: START_AT_LOGIN_KEY });
      const read = queries.getQueryState<StartAtLogin>(START_AT_LOGIN_KEY);
      return read?.status === 'success' && read.data !== undefined && holdsChoice(read.data, chosen)
        ? { kind: 'changed', held: read.data.system === 'needs_approval' }
        : { kind: 'unconfirmed' };
    }
    await queries.refetchQueries({ queryKey: START_AT_LOGIN_KEY });
    if (answer.chosen !== chosen) return { kind: 'unconfirmed' };
    return { kind: 'changed', held: answer.system === 'needs_approval' };
  };
}

export async function openLoginItemsSettings(): Promise<void> {
  await bridge()?.openLoginItemsSettings?.();
}
