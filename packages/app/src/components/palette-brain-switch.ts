import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { createContext, type ReactNode } from 'react';
import type { BrainSearchEntry, BrainSearchFetchResult } from './command-palette-search.ts';

export interface PaletteBrainTag {
  readonly name: string;
  readonly count: number;
  readonly isLeaf: boolean;
}

export interface PaletteBrainRead<Subject, Answer> {
  readonly queryKey: (brainKey: string, subject: Subject) => readonly unknown[];
  readonly read: (brainKey: string, subject: Subject, signal: AbortSignal) => Promise<Answer>;
}

export interface PaletteBrainPages {
  readonly entries: readonly BrainSearchEntry[];
  readonly truncated: boolean;
}

export interface PaletteBrainTags {
  readonly tags: readonly PaletteBrainTag[];
  readonly truncated: boolean;
}

export interface PaletteBrainFilters {
  readonly tags: PaletteBrainRead<null, PaletteBrainTags>;
  readonly tagPages: PaletteBrainRead<string, PaletteBrainPages>;
  readonly people: PaletteBrainRead<null, readonly CommentMentionCandidate[]>;
  readonly mentionPages: PaletteBrainRead<string, BrainSearchFetchResult>;
}

interface PaletteSwitchBrain {
  readonly key: string;
  readonly name: string;
  readonly icon: ReactNode;
  readonly switchTo: () => void;
}

export interface PaletteSearchableBrain {
  readonly key: string;
  readonly name: string;
  readonly icon: ReactNode;
}

export interface PaletteBrainSearch {
  readonly current: { readonly key: string; readonly name: string } | null;
  readonly brains: readonly PaletteSearchableBrain[];
  readonly queryKey: (brainKey: string, query: string) => readonly unknown[];
  readonly search: (
    brainKey: string,
    query: string,
    signal: AbortSignal,
  ) => Promise<BrainSearchFetchResult>;
  readonly open: (brainKey: string, entry: BrainSearchEntry) => void;
  readonly filters?: PaletteBrainFilters;
}

export class PaletteBrainSearchFailure extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(cause: unknown, retryAfterMs: number | undefined) {
    super('The brain search request failed.', { cause });
    this.name = 'PaletteBrainSearchFailure';
    this.retryAfterMs = retryAfterMs;
  }
}

export interface PaletteSettingsEntry {
  readonly key: string;
  readonly label: string;
  readonly place: string;
  readonly keywords: readonly string[];
  readonly brainKey?: string;
  readonly open: () => void;
}

export interface PaletteBrainDiscovery {
  readonly status: 'loading' | 'failed' | 'outdated' | 'ready';
  readonly settingUp: number;
}

export interface PaletteBrainSwitch {
  readonly brains: readonly PaletteSwitchBrain[];
  readonly openBrain?: PaletteSwitchBrain;
  readonly brainSearch?: PaletteBrainSearch;
  readonly brainDiscovery?: PaletteBrainDiscovery;
  readonly workspaceKey?: string;
  readonly settings?: readonly PaletteSettingsEntry[];
}

export const PaletteBrainSwitchContext = createContext<PaletteBrainSwitch | null>(null);
