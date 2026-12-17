import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { createElement } from 'react';
import { PALETTE_BRAINS_SEARCH_PER_BRAIN } from '@/components/command-palette-filters';
import type { BrainSearchEntry } from '@/components/command-palette-search';
import {
  brainSearchRequest as brainPaletteSearchRequest,
  mentionPagesRequest,
  readBrainSearchAnswer,
} from '@/components/command-palette-search';
import { tagPageEntryOf } from '@/components/command-palette-tag-search';
import {
  type PaletteBrainFilters,
  PaletteBrainSearchFailure,
  type PaletteBrainSwitch,
} from '@/components/palette-brain-switch';
import { readMentionPeople } from '@/lib/data/resources/mention-people';
import { hashFromAssetPath, hashFromDocPath, hashFromFolderPath } from '@/lib/doc-hash';
import { nextPageQuery, readListPages } from '@/lib/list-pages';
import { BrainAudienceIcon } from './BrainAudienceIcon';
import { openSharedFile, switchToBrain } from './brain-switch';
import {
  brainFilterQueryKeys,
  brainSearchQueryKey,
  brainSearchRequest,
  skippedAccountQuery,
  useSignedInAccount,
} from './shell-data';
import { matchesShellBrain, shellBrains } from './shell-lists';
import { useShellPaletteSettings } from './shell-palette-settings';
import { usePaletteWorkspaceAlias } from './use-palette-workspace';
import { useRouteWorkspace } from './use-route-workspace';
import { useShellWorkspace } from './use-shell-location';

const PALETTE_LIST_MAX = 2_000;

function searchInput(brainKey: string, query: string) {
  return {
    brainId: brainKey,
    ...brainPaletteSearchRequest(query, PALETTE_BRAINS_SEARCH_PER_BRAIN),
  };
}

function mentionInput(brainKey: string, userId: string) {
  return { brainId: brainKey, ...mentionPagesRequest(userId) };
}

async function askBrain<Answer>(
  accountId: string,
  ask: (api: ReturnType<typeof brainSearchRequest>['api']) => Promise<Answer>,
): Promise<Answer> {
  const request = brainSearchRequest(accountId);
  try {
    return await ask(request.api);
  } catch (error) {
    throw new PaletteBrainSearchFailure(error, request.retryAfterMs());
  }
}

function brainFilters(accountId: string): PaletteBrainFilters {
  const keys = brainFilterQueryKeys(accountId);
  return {
    tags: {
      queryKey: (brainKey) => keys.tags(brainKey),
      read: async (brainKey, _subject, signal) => {
        const answer = await readListPages(
          (cursor) =>
            askBrain(accountId, (api) =>
              api.brains.tags.list({ brainId: brainKey, ...nextPageQuery(cursor) }, { signal }),
            ),
          PALETTE_LIST_MAX,
        );
        return { tags: answer.items, truncated: answer.truncated };
      },
    },
    tagPages: {
      queryKey: (brainKey, name) => keys.tagPages(brainKey, name),
      read: async (brainKey, name, signal) => {
        const answer = await readListPages(
          (cursor) =>
            askBrain(accountId, (api) =>
              api.brains.tags.documents.list(
                { brainId: brainKey, name, ...nextPageQuery(cursor) },
                { signal },
              ),
            ),
          PALETTE_LIST_MAX,
        );
        return {
          entries: answer.items
            .toSorted((a, b) => a.path.localeCompare(b.path))
            .map(tagPageEntryOf),
          truncated: answer.truncated,
        };
      },
    },
    people: {
      queryKey: (brainKey) => keys.people(brainKey),
      read: async (brainKey, _subject, signal) =>
        (await askBrain(accountId, (api) => readMentionPeople(api, brainKey, signal))).candidates,
    },
    mentionPages: {
      queryKey: (brainKey, userId) =>
        brainSearchQueryKey(accountId, mentionInput(brainKey, userId)),
      read: async (brainKey, userId, signal) =>
        readBrainSearchAnswer(
          await askBrain(accountId, (api) =>
            api.brains.search(mentionInput(brainKey, userId), { signal }),
          ),
        ),
    },
  };
}

function resultHash(entry: BrainSearchEntry): string {
  if (entry.kind === 'folder') return hashFromFolderPath(entry.path);
  return entry.documentPath === undefined
    ? hashFromAssetPath(entry.path)
    : hashFromDocPath(entry.documentPath);
}

export function useShellPaletteBrainSwitch(): PaletteBrainSwitch | null {
  const router = useRouter();
  const account = useSignedInAccount();
  const accountId = account.data?.id ?? null;
  const shell = useShellWorkspace(accountId);
  const resolved = usePaletteWorkspaceAlias(accountId);
  const fallback = useRouteWorkspace(shell.workspace === undefined ? resolved.alias : null);
  const workspace = shell.workspace ?? fallback.workspace ?? undefined;
  const workspaces = useQuery({
    ...(shell.queries?.workspaces() ?? skippedAccountQuery),
    enabled: accountId !== null && resolved.alias !== null && workspace === undefined,
  });
  const brains = useQuery({
    ...(shell.queries?.brains(workspace?.workspaceId ?? '') ?? skippedAccountQuery),
    enabled: workspace !== undefined,
  });
  const settings = useShellPaletteSettings();
  if (accountId === null) return { brains: [], settings };
  if (workspace === undefined) {
    const unresolved = () => {
      if (resolved.status !== 'known') return resolved.status;
      if (resolved.alias === null) return null;
      if (workspaces.isError) return 'failed';
      return workspaces.data === undefined ? 'loading' : null;
    };
    const status = unresolved();
    return {
      brains: [],
      settings,
      ...(status === null ? {} : { brainDiscovery: { status, settingUp: 0 } }),
    };
  }
  if (brains.data === undefined) {
    return {
      brains: [],
      settings,
      workspaceKey: workspace.workspaceId,
      brainDiscovery: { status: brains.isError ? 'failed' : 'loading', settingUp: 0 },
    };
  }
  const listed = shellBrains(brains.data);
  const ready = listed.filter((brain) => brain.availability === 'ready');
  const current = ready.find((brain) => matchesShellBrain(brain, shell.brain)) ?? null;
  const switchRow = (brain: (typeof ready)[number]) => ({
    key: brain.brainId,
    name: brain.name,
    icon: createElement(BrainAudienceIcon, { audience: brain.audience }),
    switchTo: () =>
      void switchToBrain(router, {
        workspace: workspace.alias,
        brain: brain.alias,
        name: brain.name,
        refreshBrains: () => void brains.refetch(),
        focus: 'heading',
      }),
  });
  return {
    brains: ready.filter((brain) => brain !== current).map(switchRow),
    ...(current === null ? {} : { openBrain: switchRow(current) }),
    settings,
    workspaceKey: workspace.workspaceId,
    brainDiscovery: {
      status: brains.isError ? 'outdated' : 'ready',
      settingUp: listed.filter((brain) => brain.availability === 'setting-up').length,
    },
    brainSearch: {
      current: current === null ? null : { key: current.brainId, name: current.name },
      brains: ready.map((brain) => ({
        key: brain.brainId,
        name: brain.name,
        icon: createElement(BrainAudienceIcon, { audience: brain.audience }),
      })),
      queryKey: (brainKey, query) => brainSearchQueryKey(accountId, searchInput(brainKey, query)),
      search: async (brainKey, query, signal) =>
        readBrainSearchAnswer(
          await askBrain(accountId, (api) =>
            api.brains.search(searchInput(brainKey, query), { signal }),
          ),
        ),
      filters: brainFilters(accountId),
      open: (brainKey, entry) => {
        const brain = ready.find((candidate) => candidate.brainId === brainKey);
        if (brain === undefined) return;
        void openSharedFile(router, {
          workspace: workspace.alias,
          brain: brain.alias,
          hash: resultHash(entry).slice(1),
          name: brain.name,
          focus: 'heading',
        });
      },
    },
  };
}
