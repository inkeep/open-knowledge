import type { JSONContent } from '@tiptap/core';
import { useSyncExternalStore } from 'react';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import { getBrainScope, subscribeBrainScope } from '@/lib/brain-scope';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import { pageAccountForStorage } from '@/lib/storage-scope';
import { parseStickyThreadAgent } from '@/lib/unified-agent-store';

export const ASK_HASH = '#ask';

const HOME_ASK_BASE = 'home-ask-v1';
const SIGNED_OUT_HOME_ASK_NAME = `ok-${HOME_ASK_BASE}`;
const ARRIVAL_WINDOW_MS = 30_000;

export interface HomeAsk {
  readonly id: string;
  readonly brainPath: string;
  readonly prompt: string;
  readonly agent: string;
  readonly agentName: string;
  readonly fileCount: number;
  readonly fileNames?: readonly string[];
  readonly doc?: JSONContent;
  readonly askedAt?: number;
}

export interface ArrivalAsk extends HomeAsk {
  readonly files: readonly File[];
}

function isHomeAsk(value: unknown): value is HomeAsk {
  if (typeof value !== 'object' || value === null) return false;
  const ask = value as Record<string, unknown>;
  return (
    typeof ask.id === 'string' &&
    typeof ask.brainPath === 'string' &&
    typeof ask.prompt === 'string' &&
    typeof ask.agent === 'string' &&
    typeof ask.agentName === 'string' &&
    typeof ask.fileCount === 'number' &&
    (ask.fileNames === undefined ||
      (Array.isArray(ask.fileNames) && ask.fileNames.every((name) => typeof name === 'string'))) &&
    (ask.doc === undefined || (typeof ask.doc === 'object' && ask.doc !== null)) &&
    (ask.askedAt === undefined || typeof ask.askedAt === 'number')
  );
}

function inBrain(pathname: string, brainPath: string): boolean {
  const base = brainPath.replace(/\/+$/, '');
  return pathname === base || pathname.startsWith(`${base}/`);
}

function homeAskItem() {
  const page = pageAccountForStorage();
  if (page === undefined) return undefined;
  if (page.signedIn) return sessionItem(HOME_ASK_BASE, { per: 'account', account: page.account });
  return sessionItem(SIGNED_OUT_HOME_ASK_NAME, {
    per: 'app',
    because: 'an ask typed on Home while signed out belongs to no account',
  });
}

// precedent #project-scope-as-one-unit app-wide: files picked on Home, held in this window with the ask that carries them until a brain sends that ask.
let heldFiles: { readonly askId: string; readonly files: readonly File[] } | null = null;

export function rememberHomeAsk(
  ask: Omit<HomeAsk, 'id' | 'fileCount' | 'fileNames' | 'askedAt'>,
  files: readonly File[] = [],
  lostFileNames: readonly string[] = [],
): boolean {
  const id = crypto.randomUUID();
  const fileNames = [...files.map((file) => file.name), ...lostFileNames];
  const stored = homeAskItem()?.write(
    JSON.stringify({
      ...ask,
      id,
      askedAt: performance.timeOrigin + performance.now(),
      fileCount: fileNames.length,
      ...(fileNames.length === 0 ? {} : { fileNames }),
    } satisfies HomeAsk),
  );
  if (stored !== true) return false;
  heldFiles = files.length === 0 ? null : { askId: id, files };
  return true;
}

export function namesLeft(names: readonly string[], taken: readonly string[]): string[] {
  const left = [...taken];
  return names.filter((name) => {
    const at = left.indexOf(name);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

export function forgetHomeAskFile(ask: ArrivalAsk, file: File): ArrivalAsk {
  const { files: picked, ...stored } = ask;
  const files = picked.filter((held) => held !== file);
  const record: HomeAsk = {
    ...stored,
    fileCount: Math.max(0, ask.fileCount - 1),
    fileNames: namesLeft(ask.fileNames ?? [], [file.name]),
  };
  if (storedHomeAsk()?.id === ask.id) homeAskItem()?.write(JSON.stringify(record));
  if (heldFiles?.askId === ask.id) heldFiles = { askId: ask.id, files };
  return { ...record, files };
}

function storedHomeAsk(): HomeAsk | null {
  const raw = homeAskItem()?.read() ?? null;
  if (raw === null) return null;
  const ask: unknown = JSON.parse(raw);
  return isHomeAsk(ask) ? ask : null;
}

export function homeAskAgent(ask: HomeAsk): ChatAgentRef | null {
  const agent = parseStickyThreadAgent(ask.agent);
  return agent?.kind === 'concrete' ? { source: agent.source, id: agent.id } : null;
}

export function homeAskClickedAt(ask: HomeAsk): number | undefined {
  if (ask.askedAt === undefined) return undefined;
  const clickedAt = ask.askedAt - performance.timeOrigin;
  return clickedAt <= performance.now() ? clickedAt : undefined;
}

export function peekHomeAsk(pathname?: string): ArrivalAsk | null {
  const ask = storedHomeAsk();
  if (ask === null) return null;
  if (pathname !== undefined && !inBrain(pathname, ask.brainPath)) return null;
  return { ...ask, files: heldFiles?.askId === ask.id ? heldFiles.files : [] };
}

type Arrival =
  | {
      readonly phase: 'arriving';
      readonly brainPath: string | null;
      readonly expiry: ReturnType<typeof setTimeout>;
    }
  | { readonly phase: 'held'; readonly brainPath: string | null; readonly askId: string };

// precedent #project-scope-as-one-unit app-wide: the ask Home last opened a brain to start, shown in that brain's empty state from arrival until its composer sends or lets go of it.
let arrival: Arrival | null = null;
const arrivalListeners = new Set<() => void>();

function setArrival(next: Arrival | null): void {
  if (arrival?.phase === 'arriving') clearTimeout(arrival.expiry);
  arrival = next;
  for (const listener of arrivalListeners) listener();
}

function subscribeArrival(listener: () => void): () => void {
  arrivalListeners.add(listener);
  return () => arrivalListeners.delete(listener);
}

subscribeBrainScope(() => {
  if (arrival !== null && arrival.brainPath !== getBrainScope().brainPath) setArrival(null);
});

export function queueHomeArrival(): void {
  const expiry = setTimeout(() => setArrival(null), ARRIVAL_WINDOW_MS);
  setArrival({ phase: 'arriving', brainPath: getBrainScope().brainPath, expiry });
}

export function useHomeArrivalShown(): boolean {
  return useSyncExternalStore(
    subscribeArrival,
    () => arrival !== null,
    () => false,
  );
}

export function takeArrivalPrompt(pathname: string): ArrivalAsk | null {
  if (arrival?.phase !== 'arriving') return null;
  const { brainPath } = arrival;
  const ask = peekHomeAsk(pathname);
  setArrival(ask === null ? null : { phase: 'held', brainPath, askId: ask.id });
  return ask;
}

export function releaseHomeArrival(askId: string): void {
  if (arrival?.phase === 'held' && arrival.askId === askId) setArrival(null);
}

export function settleHomeAsk(askId: string): void {
  if (storedHomeAsk()?.id === askId) homeAskItem()?.remove();
  if (heldFiles?.askId === askId) heldFiles = null;
  releaseHomeArrival(askId);
}
