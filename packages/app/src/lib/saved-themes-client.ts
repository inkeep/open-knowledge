import type { LocalSettingsThemeList } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  decodeRefusal,
  GENERIC_REFUSAL,
} from '@inkeep/openknowledge-core/public-api';
import type { SavedThemeScheme } from '@inkeep/openknowledge-core/schemas/api';
import type { Base16Scheme } from '@inkeep/openknowledge-core/theme/base16';
import { SETTINGS_THEME_SCHEMA_VERSION } from '@inkeep/openknowledge-core/user-settings-api';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  createElement,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  base16ToTokens,
  COLOR_THEMES,
  type ColorTheme,
  savedThemeScheme,
} from '@/lib/color-themes';
import {
  type PersonalThemeLibrary,
  usePersonalConnection,
} from '@/settings/root/personal-connection';
import {
  PersonalSettingsSignedOut,
  ThemeListIncomplete,
} from './data/clients/personal-settings-client';
import { SIGNED_IN_SESSION_KEY } from './data/query-roots';
import { readAgain } from './data/read-again';
import { publicApiCall, publicApiFailureReason } from './public-api-failure';
import type { SettingsResult } from './settings-request';
import { INITIAL_THEME_TOOLS, themeToolsReducer } from './theme-tools-state';

const THEME_CALLS = {
  list: publicApiCall((api) => api.me.settings.themes.list),
  create: publicApiCall((api) => api.me.settings.themes.create),
  update: publicApiCall((api) => api.me.settings.themes.replace),
  delete: publicApiCall((api) => api.me.settings.themes.delete),
};

type SavedThemeWarning = LocalSettingsThemeList['unusable'][number];

interface SavedThemesData {
  themes: readonly ColorTheme[];
  warnings: readonly SavedThemeWarning[];
}

interface SavedThemesClientValue extends SavedThemesData {
  canSaveThemes: boolean;
  loaded: boolean;
  loadError: boolean;
  refresh: () => Promise<boolean>;
  createTheme: (input: { name: string; scheme: SavedThemeScheme }) => Promise<SaveSavedThemeResult>;
  updateTheme: (input: { id: string; scheme: Base16Scheme }) => Promise<UpdateSavedThemeResult>;
  deleteTheme: (id: string) => Promise<DeleteSavedThemeResult>;
  themeIncarnations: Readonly<Record<string, number>>;
}

export interface SavedThemeEditorValue {
  editingThemeId: string | null;
  themeEditorOpen: boolean;
  themeEditorOpenNonce: number;
  selectThemeToEdit: (id: string | null) => void;
  colorThemesOpen: boolean;
  setColorThemesOpen: (open: boolean) => void;
  leaveColorThemes: () => void;
}

export type SaveSavedThemeResult =
  | { ok: true; id: string }
  | {
      ok: false;
      reason: 'name-taken' | 'name-invalid' | 'limit-reached' | 'unexpected' | 'superseded';
    };

export type UpdateSavedThemeResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'not-found' | 'unexpected' | 'superseded' };

type DeleteSavedThemeResult =
  | {
      ok: true;
      existed: true;
      scheme: SavedThemeScheme;
      restore: () => Promise<SaveSavedThemeResult>;
    }
  | { ok: true; existed: false }
  | { ok: false; reason: 'unexpected' | 'superseded' };

const SUPERSEDED = { ok: false, reason: 'superseded' } as const;

interface SavedThemesSnapshot extends SavedThemesData {
  etags: ReadonlyMap<string, string>;
  schemes: ReadonlyMap<string, SavedThemeScheme>;
}

const EMPTY_SNAPSHOT: SavedThemesSnapshot = {
  themes: COLOR_THEMES,
  warnings: [],
  etags: new Map(),
  schemes: new Map(),
};

type SavedThemesOwner = PersonalThemeLibrary | null;

interface MountedSavedThemesOwner {
  readonly client: SavedThemesOwner;
}

interface OwnedSnapshot {
  readonly owner: SavedThemesOwner;
  readonly snapshot: SavedThemesSnapshot;
}

interface LoadState {
  readonly owner: SavedThemesOwner;
  readonly loaded: boolean;
  readonly loadError: boolean;
}

function savedThemeSchemeToColorTheme(id: string, scheme: Base16Scheme): ColorTheme {
  return {
    id,
    label: scheme.name,
    kind: scheme.variant,
    scheme,
    toTokens: () => base16ToTokens(scheme),
  };
}

export function savedThemesSnapshot(
  list: Pick<LocalSettingsThemeList, 'items' | 'unusable'>,
): SavedThemesSnapshot {
  const schemes = new Map(list.items.map((item) => [item.id, savedThemeScheme(item.scheme)]));
  const saved = [...schemes].map(([id, scheme]) => savedThemeSchemeToColorTheme(id, scheme));
  return {
    themes: saved.length === 0 ? COLOR_THEMES : [...COLOR_THEMES, ...saved],
    warnings: list.unusable,
    etags: new Map(list.items.map((item) => [item.id, item.etag])),
    schemes,
  };
}

function withThemesReadThrough(
  previous: SavedThemesSnapshot,
  read: Pick<LocalSettingsThemeList, 'items' | 'unusable'>,
): SavedThemesSnapshot {
  const fresh = savedThemesSnapshot(read);
  const readIds = new Set([...read.items, ...read.unusable].map(({ id }) => id));
  const unread = (id: string) => !readIds.has(id);
  const keptIds = new Set([...previous.schemes.keys()].filter(unread));
  const keptThemes = previous.themes.filter(({ id }) => keptIds.has(id));
  const themes = [...fresh.themes, ...keptThemes];
  return {
    themes: keptThemes.length === 0 ? fresh.themes : themes,
    warnings: [...fresh.warnings, ...previous.warnings.filter(({ id }) => unread(id))],
    etags: new Map([...fresh.etags, ...[...previous.etags].filter(([id]) => keptIds.has(id))]),
    schemes: new Map([
      ...fresh.schemes,
      ...[...previous.schemes].filter(([id]) => keptIds.has(id)),
    ]),
  };
}

function warnSavedThemeRequestFailure(
  action: 'list' | 'create' | 'update' | 'delete',
  reason: string,
  status: number | null,
): void {
  console.warn(
    JSON.stringify({
      event: 'ok-saved-theme-request-failed',
      action,
      reason,
      ...(status === null ? {} : { status }),
    }),
  );
}

const SavedThemesClientContext = createContext<SavedThemesClientValue | null>(null);
const SavedThemeEditorContext = createContext<SavedThemeEditorValue | null>(null);

export function SavedThemesProvider({ children }: { children: ReactNode }) {
  const { themeLibrary } = usePersonalConnection();
  return createElement(
    SavedThemesClient,
    { owner: themeLibrary },
    createElement(SavedThemeEditor, null, children),
  );
}

function SavedThemesClient({ children, owner }: { children?: ReactNode; owner: SavedThemesOwner }) {
  const queries = useQueryClient();
  const ownerRef = useRef<MountedSavedThemesOwner | null>(null);
  const requestTheme = async <Value>(
    requestOwner: MountedSavedThemesOwner,
    action: keyof typeof THEME_CALLS,
    run: () => Promise<Value>,
  ): Promise<SettingsResult<Value>> => {
    try {
      return { ok: true, snapshot: await run() };
    } catch (error) {
      if (error instanceof PersonalSettingsSignedOut) {
        if (error.rereadSession && requestOwner === ownerRef.current)
          await readAgain(queries, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' });
        return {
          ok: false,
          reason: 'unauthenticated',
          status: 401,
          problem: null,
          refusedForAnotherAccount: true,
        };
      }
      const failure = classifyPublicApiError(error);
      const refusal = failure.defined ? decodeRefusal(failure.data) : GENERIC_REFUSAL;
      return {
        ok: false,
        reason: publicApiFailureReason(
          failure,
          new Map([['precondition-failed', 'conflict'] as const]),
          THEME_CALLS[action],
        ),
        status: failure.status ?? null,
        problem: null,
        ...(refusal.reason === null ? {} : { refusal }),
      };
    }
  };
  const [data, setData] = useState<OwnedSnapshot>({ owner, snapshot: EMPTY_SNAPSHOT });
  const [load, setLoad] = useState<LoadState>({ owner, loaded: false, loadError: false });
  const themeIncarnationsRef = useRef<Record<string, number>>({});
  const [themeIncarnations, setThemeIncarnations] = useState<Readonly<Record<string, number>>>({});
  const mutationVersionRef = useRef(0);
  const dataRef = useRef(data);
  const snapshotOf = (requestOwner: SavedThemesOwner): SavedThemesSnapshot =>
    dataRef.current.owner === requestOwner ? dataRef.current.snapshot : EMPTY_SNAPSHOT;
  const commitData = (requestOwner: SavedThemesOwner, next: SavedThemesSnapshot) => {
    const owned = { owner: requestOwner, snapshot: next };
    dataRef.current = owned;
    setData(owned);
  };
  const commitLoad = (requestOwner: SavedThemesOwner, loaded: boolean, loadError: boolean) => {
    setLoad((current) => ({
      owner: requestOwner,
      loaded: loaded || (current.owner === requestOwner && current.loaded),
      loadError,
    }));
  };
  const [requestManager] = useState(() => {
    let generation = 0;
    let inFlight: Promise<boolean> | null = null;
    let trailingRequested = false;
    let activeController: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const retryDelays = [250, 1_000, 4_000] as const;

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
    };

    const refresh = (): Promise<boolean> => {
      if (inFlight) {
        trailingRequested = true;
        return inFlight;
      }
      const requestGeneration = generation;
      const run = async () => {
        let latestResponseAuthoritative = false;
        do {
          trailingRequested = false;
          const requestOwner = ownerRef.current;
          if (requestOwner === null) return false;
          const { client } = requestOwner;
          if (client === null) {
            commitData(client, EMPTY_SNAPSHOT);
            commitLoad(client, true, false);
            return true;
          }
          const requestVersion = mutationVersionRef.current;
          const controller = new AbortController();
          activeController = controller;
          let incomplete: ThemeListIncomplete | undefined;
          const result = await requestTheme(requestOwner, 'list', async () => {
            try {
              return await client.listThemes(controller.signal);
            } catch (error) {
              if (!(error instanceof ThemeListIncomplete)) throw error;
              incomplete = error;
              throw error.cause;
            }
          });
          if (requestGeneration !== generation || requestOwner !== ownerRef.current) return false;
          if (
            incomplete !== undefined &&
            !controller.signal.aborted &&
            requestVersion === mutationVersionRef.current
          )
            commitData(client, withThemesReadThrough(snapshotOf(client), incomplete.read));
          const next = result.ok ? savedThemesSnapshot(result.snapshot) : null;
          if (!result.ok && !controller.signal.aborted)
            warnSavedThemeRequestFailure('list', result.reason, result.status);
          latestResponseAuthoritative = next !== null;
          if (next !== null) {
            clearRetryTimer();
            if (requestVersion === mutationVersionRef.current) commitData(client, next);
            commitLoad(client, true, false);
          } else {
            commitLoad(client, false, true);
          }
        } while (trailingRequested);
        return latestResponseAuthoritative;
      };
      const promise = run().finally(() => {
        if (inFlight === promise) inFlight = null;
      });
      inFlight = promise;
      return promise;
    };

    const startAutomaticRetry = () => {
      generation += 1;
      const retryGeneration = generation;
      activeController?.abort();
      activeController = null;
      inFlight = null;
      trailingRequested = false;
      clearRetryTimer();

      const load = async (attempt: number) => {
        const authoritative = await refresh();
        if (retryGeneration !== generation || authoritative || attempt >= retryDelays.length) {
          return;
        }
        retryTimer = setTimeout(() => void load(attempt + 1), retryDelays[attempt]);
      };

      void load(0);
      return () => {
        if (retryGeneration !== generation) return;
        generation += 1;
        activeController?.abort();
        activeController = null;
        inFlight = null;
        trailingRequested = false;
        clearRetryTimer();
      };
    };

    return { refresh, startAutomaticRetry };
  });
  const refresh = requestManager.refresh;
  const [mutations] = useState(() => {
    const tails = new Map<string, Promise<void>>();
    const enqueue = <Result>(id: string, mutation: () => Promise<Result>): Promise<Result> => {
      const previous = tails.get(id) ?? Promise.resolve();
      const result = previous.then(mutation, mutation);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(id, tail);
      void tail.finally(() => {
        if (tails.get(id) === tail) tails.delete(id);
      });
      return result;
    };
    const upsertTheme = (
      requestOwner: SavedThemesOwner,
      id: string,
      scheme: SavedThemeScheme,
      etag: string,
    ) => {
      mutationVersionRef.current += 1;
      const current = snapshotOf(requestOwner);
      const nextTheme = savedThemeSchemeToColorTheme(id, scheme);
      commitData(requestOwner, {
        themes: current.themes.some((theme) => theme.id === id)
          ? current.themes.map((theme) => (theme.id === id ? nextTheme : theme))
          : [...current.themes, nextTheme],
        warnings: current.warnings.filter((warning) => warning.id !== id),
        etags: new Map(current.etags).set(id, etag),
        schemes: new Map(current.schemes).set(id, scheme),
      });
    };
    const removeTheme = (requestOwner: SavedThemesOwner, id: string) => {
      const nextIncarnations = {
        ...themeIncarnationsRef.current,
        [id]: (themeIncarnationsRef.current[id] ?? 0) + 1,
      };
      themeIncarnationsRef.current = nextIncarnations;
      setThemeIncarnations(nextIncarnations);
      mutationVersionRef.current += 1;
      const current = snapshotOf(requestOwner);
      const without = <V>(map: ReadonlyMap<string, V>) => {
        const next = new Map(map);
        next.delete(id);
        return next;
      };
      commitData(requestOwner, {
        themes: current.themes.filter((theme) => theme.id !== id),
        warnings: current.warnings.filter((warning) => warning.id !== id),
        etags: without(current.etags),
        schemes: without(current.schemes),
      });
    };
    const freshEtag = async (
      requestOwner: SavedThemesOwner,
      id: string,
    ): Promise<string | undefined> => {
      await refresh();
      return snapshotOf(requestOwner).etags.get(id);
    };
    const ownerEnded = (requestOwner: MountedSavedThemesOwner) => requestOwner !== ownerRef.current;
    const superseded = (requestOwner: MountedSavedThemesOwner, result: SettingsResult<unknown>) =>
      ownerEnded(requestOwner) || (!result.ok && result.refusedForAnotherAccount === true);
    const createTheme = (
      requestOwner: MountedSavedThemesOwner | null,
      input: { name: string; scheme: SavedThemeScheme },
    ) =>
      enqueue(`create:${input.name}`, async (): Promise<SaveSavedThemeResult> => {
        if (requestOwner === null || ownerEnded(requestOwner)) return SUPERSEDED;
        const { client } = requestOwner;
        if (client === null) return { ok: false, reason: 'unexpected' };
        const result = await requestTheme(requestOwner, 'create', () =>
          client.createTheme({ ...input, schemaVersion: SETTINGS_THEME_SCHEMA_VERSION }),
        );
        if (superseded(requestOwner, result)) return SUPERSEDED;
        if (result.ok) {
          upsertTheme(
            client,
            result.snapshot.id,
            savedThemeScheme(result.snapshot.scheme),
            result.snapshot.etag,
          );
          return { ok: true, id: result.snapshot.id };
        }
        warnSavedThemeRequestFailure('create', result.reason, result.status);
        if (result.status === 409)
          return result.refusal?.reason === 'account_limit'
            ? { ok: false, reason: 'limit-reached' }
            : { ok: false, reason: 'name-taken' };
        if (result.status === 400) return { ok: false, reason: 'name-invalid' };
        return { ok: false, reason: 'unexpected' };
      });
    const updateTheme = (
      requestOwner: MountedSavedThemesOwner | null,
      input: { id: string; scheme: Base16Scheme },
    ) =>
      enqueue(input.id, async (): Promise<UpdateSavedThemeResult> => {
        if (requestOwner === null || ownerEnded(requestOwner)) return SUPERSEDED;
        const { client } = requestOwner;
        if (client === null) return { ok: false, reason: 'unexpected' };
        let etag = snapshotOf(client).etags.get(input.id) ?? (await freshEtag(client, input.id));
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (ownerEnded(requestOwner)) return SUPERSEDED;
          if (etag === undefined) return { ok: false, reason: 'not-found' };
          const ifMatch = etag;
          const result = await requestTheme(requestOwner, 'update', () =>
            client.updateTheme({
              schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
              themeId: input.id,
              scheme: { ...input.scheme },
              ifMatch,
            }),
          );
          if (superseded(requestOwner, result)) return SUPERSEDED;
          if (result.ok) {
            upsertTheme(
              client,
              input.id,
              savedThemeScheme(result.snapshot.scheme),
              result.snapshot.etag,
            );
            return { ok: true, id: input.id };
          }
          if (result.status === 404) return { ok: false, reason: 'not-found' };
          if (result.reason !== 'conflict') {
            warnSavedThemeRequestFailure('update', result.reason, result.status);
            return { ok: false, reason: 'unexpected' };
          }
          etag = await freshEtag(client, input.id);
        }
        return ownerEnded(requestOwner) ? SUPERSEDED : { ok: false, reason: 'unexpected' };
      });
    const deleteTheme = (requestOwner: MountedSavedThemesOwner | null, id: string) =>
      enqueue(id, async (): Promise<DeleteSavedThemeResult> => {
        if (requestOwner === null || ownerEnded(requestOwner)) return SUPERSEDED;
        const { client } = requestOwner;
        if (client === null) return { ok: false, reason: 'unexpected' };
        const { schemes, etags } = snapshotOf(client);
        const scheme = schemes.get(id);
        const etag = etags.get(id);
        if (scheme === undefined || etag === undefined) return { ok: true, existed: false };
        const result = await requestTheme(requestOwner, 'delete', () =>
          client.deleteTheme({ params: { themeId: id }, query: { ifMatch: etag } }),
        );
        if (superseded(requestOwner, result)) return SUPERSEDED;
        if (result.ok) {
          removeTheme(client, id);
          return {
            ok: true,
            existed: true,
            scheme,
            restore: () => createTheme(requestOwner, { name: scheme.name, scheme }),
          };
        }
        if (result.status === 404) {
          removeTheme(client, id);
          return { ok: true, existed: false };
        }
        warnSavedThemeRequestFailure('delete', result.reason, result.status);
        return { ok: false, reason: 'unexpected' };
      });
    return {
      createTheme: (input: { name: string; scheme: SavedThemeScheme }) =>
        createTheme(ownerRef.current, input),
      updateTheme: (input: { id: string; scheme: Base16Scheme }) =>
        updateTheme(ownerRef.current, input),
      deleteTheme: (id: string) => deleteTheme(ownerRef.current, id),
    };
  });

  useLayoutEffect(() => {
    ownerRef.current = { client: owner };
    return () => {
      ownerRef.current = null;
    };
  }, [owner]);
  useEffect(() => {
    if (owner === null) {
      void requestManager.refresh();
      return;
    }
    return requestManager.startAutomaticRetry();
  }, [requestManager, owner]);

  const snapshot = data.owner === owner ? data.snapshot : EMPTY_SNAPSHOT;
  const loaded = load.owner === owner && load.loaded;
  const loadError = load.owner === owner && load.loadError;
  return createElement(
    SavedThemesClientContext,
    {
      value: {
        canSaveThemes: owner !== null,
        themes: snapshot.themes,
        warnings: snapshot.warnings,
        loaded,
        loadError,
        refresh,
        ...mutations,
        themeIncarnations,
      },
    },
    children,
  );
}

function SavedThemeEditor({ children }: { children?: ReactNode }) {
  const [state, dispatch] = useReducer(themeToolsReducer, INITIAL_THEME_TOOLS);
  const value: SavedThemeEditorValue = {
    editingThemeId: state.editingThemeId,
    themeEditorOpen: state.editorOpen,
    themeEditorOpenNonce: state.editorOpenNonce,
    selectThemeToEdit: (id) =>
      dispatch(id === null ? { type: 'close-editor' } : { type: 'edit', id }),
    colorThemesOpen: state.expanded,
    setColorThemesOpen: (open) => dispatch({ type: open ? 'expand' : 'collapse' }),
    leaveColorThemes: () => dispatch({ type: 'surface-left' }),
  };
  return createElement(SavedThemeEditorContext, { value }, children);
}

export function useSavedThemesClient(): SavedThemesClientValue {
  const client = use(SavedThemesClientContext);
  if (!client) throw new Error('useSavedThemesClient must be used within <SavedThemesProvider />');
  return client;
}

export function useSavedThemes(): SavedThemesClientValue & SavedThemeEditorValue {
  const client = use(SavedThemesClientContext);
  const editor = use(SavedThemeEditorContext);
  if (!client || !editor)
    throw new Error('useSavedThemes must be used within <SavedThemesProvider />');
  return { ...client, ...editor };
}

export function useOptionalSavedThemesClient(): SavedThemesClientValue | null {
  return use(SavedThemesClientContext);
}

export function useOptionalSavedThemeEditor(): SavedThemeEditorValue | null {
  return use(SavedThemeEditorContext);
}
