import { createHash } from 'node:crypto';
import {
  type LocalSettingsThemeDeleted,
  type LocalSettingsThemeList,
  localEndpointContract,
} from '@inkeep/openknowledge-core/local-api';
import { getPublicApiMeta, timeIdOrder } from '@inkeep/openknowledge-core/public-api';
import { boundedErrnoCode, FILE_LOCK_TIMEOUT_CODE } from '@inkeep/openknowledge-core/server';
import {
  type LocalSettingsThemeRecord,
  LocalSettingsThemeRecordSchema,
  type LocalSettingsThemeResource,
  type LocalSettingsThemeUnusableAnswer,
  SETTINGS_THEME_SCHEMA_VERSION,
  type SettingsThemeCreate,
  SettingsThemeIdSchema,
  type SettingsThemeReplace,
} from '@inkeep/openknowledge-core/user-settings-api';
import { z } from 'zod';
import { lookupSavedTheme, type SavedThemeEntry, scanSavedThemes } from './saved-themes-store.ts';
import {
  deleteSavedTheme,
  type SavedThemeConditionalDeleteResult,
  type SavedThemeConditionalUpdateResult,
  type SavedThemeSaveResult,
  saveSavedTheme,
  updateSavedTheme,
} from './saved-themes-write.ts';
import { isTransientReadError } from './store-compare.ts';

export type SavedThemeRefusal =
  | { readonly code: 'BAD_REQUEST'; readonly message: string }
  | { readonly code: 'SETTINGS_UNREADABLE'; readonly message: string }
  | { readonly code: 'NAME_TAKEN'; readonly message: string }
  | { readonly code: 'NOT_FOUND'; readonly message: string }
  | {
      readonly code: 'PRECONDITION_FAILED';
      readonly message: string;
      readonly data: { readonly etag: string };
    }
  | {
      readonly code: 'SERVICE_UNAVAILABLE';
      readonly message: string;
      readonly causeCode: string | undefined;
      readonly retryAfter: boolean;
    };

export type SavedThemeRefusalCode = SavedThemeRefusal['code'];

type Refusal<C extends SavedThemeRefusalCode> = Extract<SavedThemeRefusal, { readonly code: C }>;

export type SavedThemeAnswer<T, C extends SavedThemeRefusalCode = SavedThemeRefusalCode> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: Refusal<C> };

type Unavailable = 'SERVICE_UNAVAILABLE';
type Unusable = 'SETTINGS_UNREADABLE' | Unavailable;
type Absent = 'NOT_FOUND' | Unusable;

export interface SavedThemeList {
  readonly items: LocalSettingsThemeRecord[];
  readonly unusable: LocalSettingsThemeUnusableAnswer[];
  readonly nextCursor: string | null;
  readonly totalCount?: number;
}

export interface SavedThemePageRequest {
  readonly cursor?: string | undefined;
  readonly limit: number;
  readonly includeTotalCount?: boolean;
}

type ThemeRow<Theme, Unusable> =
  | { readonly kind: 'item'; readonly theme: Theme }
  | {
      readonly kind: 'unusable';
      readonly unusable: Unusable;
      readonly retryable: boolean;
    };

export type SavedThemeRow = ThemeRow<
  LocalSettingsThemeResource,
  LocalSettingsThemeList['unusable'][number]
>;

type ListedThemeRow = ThemeRow<LocalSettingsThemeRecord, LocalSettingsThemeUnusableAnswer>;

export type SavedThemeChange = SettingsThemeReplace & {
  readonly themeId: string;
  readonly ifMatch: string;
};

export interface SavedThemeRemoval {
  readonly themeId: string;
  readonly ifMatch: string;
}

export interface SavedThemesInFolder {
  list(page: SavedThemePageRequest): SavedThemeAnswer<SavedThemeList, 'BAD_REQUEST' | Unavailable>;
  read(themeId: string): SavedThemeAnswer<SavedThemeRow, 'NOT_FOUND' | Unavailable>;
  lookup(themeId: string): SavedThemeAnswer<LocalSettingsThemeRecord, Absent>;
  create(
    input: SettingsThemeCreate,
  ): Promise<SavedThemeAnswer<LocalSettingsThemeRecord, Unusable | 'NAME_TAKEN'>>;
  update(input: SavedThemeChange): Promise<SavedThemeAnswer<LocalSettingsThemeRecord>>;
  delete(input: SavedThemeRemoval): Promise<SavedThemeAnswer<LocalSettingsThemeDeleted>>;
}

type StoredTheme =
  | { readonly state: 'missing' }
  | { readonly state: 'invalid'; readonly code: string }
  | { readonly state: 'unreadable-file'; readonly code: string | undefined }
  | { readonly state: 'unreadable'; readonly code: string | undefined }
  | { readonly state: 'unsearchable' }
  | { readonly state: 'usable'; readonly theme: LocalSettingsThemeRecord };

const THIS_COMPUTER = 'local';

const THEME_ORDER = timeIdOrder(
  getPublicApiMeta(localEndpointContract.me.settings.themes.list)?.defaultOrder,
);

function inThemeOrder(left: string, right: string): number {
  return THEME_ORDER.compare({ at: null, id: left }, { at: null, id: right });
}

const ThemeCursorSchema = z.tuple([z.null(), SettingsThemeIdSchema]);

function themeCursor(themeId: string): string {
  return Buffer.from(JSON.stringify([null, themeId])).toString('base64url');
}

function themeAfterCursor(cursor: string): string | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const parsed = ThemeCursorSchema.safeParse(decoded);
  return parsed.success && themeCursor(parsed.data[1]) === cursor ? parsed.data[1] : undefined;
}

function settingsDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function storedTheme(entry: SavedThemeEntry): StoredTheme {
  if (!entry.ok) {
    return entry.code === 'read-failed'
      ? { state: 'unreadable-file', code: entry.errno }
      : { state: 'invalid', code: entry.code };
  }
  const theme = LocalSettingsThemeRecordSchema.safeParse({
    schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
    id: entry.id,
    etag: `"${settingsDigest([THIS_COMPUTER, entry.id, entry.scheme])}"`,
    scheme: entry.scheme,
    createdAt: null,
  });
  return theme.success
    ? { state: 'usable', theme: theme.data }
    : { state: 'invalid', code: 'not-a-scheme' };
}

function listedRow(entry: SavedThemeEntry, id: string): ListedThemeRow {
  const stored = storedTheme(entry);
  if (stored.state === 'usable') return { kind: 'item', theme: stored.theme };
  if (stored.state === 'unreadable-file')
    return {
      kind: 'unusable',
      unusable: { id, reason: 'unreadable', createdAt: null },
      retryable: isTransientReadError({ code: stored.code }),
    };
  return {
    kind: 'unusable',
    unusable: { id, reason: 'invalid', createdAt: null },
    retryable: false,
  };
}

function listedRows(
  entries: readonly SavedThemeEntry[],
): Pick<SavedThemeList, 'items' | 'unusable'> {
  const items: LocalSettingsThemeRecord[] = [];
  const unusable: LocalSettingsThemeUnusableAnswer[] = [];
  for (const entry of entries) {
    if (entry.id === undefined) continue;
    const row = listedRow(entry, entry.id);
    if (row.kind === 'item') items.push(row.theme);
    else unusable.push(row.unusable);
  }
  return { items, unusable };
}

type RefusedThemeCode<R> = R extends { ok: false; code: infer C } ? C : never;

const THEME_STORED = 'The theme could not be stored';
const THEME_CHANGED = 'The theme could not be changed';
const THEME_DELETED = 'The theme could not be deleted';
const THEME_UNREAD = 'The stored theme cannot be read';
const STALE_MESSAGE = 'Precondition Failed';
const THEME_UNSEARCHABLE = 'The saved themes folder holds too many files to find this theme';
const THEMES_UNLISTABLE = 'The saved themes folder holds too many files to list';
const CURSOR_REFUSED = 'This cursor is not a nextCursor from the theme list';

function refused<R extends SavedThemeRefusal>(
  refusal: R,
): {
  readonly ok: false;
  readonly refusal: R;
} {
  return { ok: false, refusal };
}

function answered<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

function conflict(message: string): Refusal<'SETTINGS_UNREADABLE'> {
  return { code: 'SETTINGS_UNREADABLE', message };
}

function unavailable(
  message: string,
  causeCode: string | undefined,
  retryAfter: boolean,
): Refusal<Unavailable> {
  return { code: 'SERVICE_UNAVAILABLE', message, causeCode, retryAfter };
}

function themeStoreBusy(message: string): Refusal<Unavailable> {
  return unavailable(`${message} (${FILE_LOCK_TIMEOUT_CODE})`, FILE_LOCK_TIMEOUT_CODE, true);
}

function themeNotFound(): Refusal<'NOT_FOUND'> {
  return { code: 'NOT_FOUND', message: 'Theme not found' };
}

function themeStoreUnreadable(code: string | undefined): Refusal<Unavailable> {
  return unavailable(
    `The saved themes cannot be read${code === undefined ? '' : ` (${code})`}`,
    code,
    false,
  );
}

type UnusableTheme = Exclude<StoredTheme, { state: 'usable' | 'missing' }>;

function unusableTheme(seen: UnusableTheme, refusedAs?: string): Refusal<Unusable> {
  const lead = (reason: string) =>
    refusedAs === undefined
      ? reason
      : `${refusedAs}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
  switch (seen.state) {
    case 'invalid':
      return conflict(lead(`The stored theme is not a usable scheme (${seen.code})`));
    case 'unreadable-file':
      return unavailable(
        lead(`${THEME_UNREAD}${seen.code === undefined ? '' : ` (${seen.code})`}`),
        seen.code,
        false,
      );
    case 'unreadable':
      return themeStoreUnreadable(seen.code);
    case 'unsearchable':
      return conflict(lead(THEME_UNSEARCHABLE));
  }
}

function absentTheme(
  seen: Exclude<StoredTheme, { state: 'usable' }>,
  refusedAs?: string,
): Refusal<Absent> {
  return seen.state === 'missing' ? themeNotFound() : unusableTheme(seen, refusedAs);
}

function themeReadBackRefusal(seen: Exclude<StoredTheme, { state: 'usable' }>): Refusal<Unusable> {
  return seen.state === 'missing' ? conflict(THEME_UNREAD) : unusableTheme(seen);
}

function staleTheme(message: string, seen: StoredTheme): SavedThemeRefusal {
  return seen.state === 'usable'
    ? {
        code: 'PRECONDITION_FAILED',
        message: STALE_MESSAGE,
        data: { etag: seen.theme.etag },
      }
    : absentTheme(seen, message);
}

function createRefusal(
  refusal: Extract<SavedThemeSaveResult, { ok: false }>,
): Refusal<Unusable | 'NAME_TAKEN'> {
  switch (refusal.code) {
    case 'lock-timeout':
      return themeStoreBusy(THEME_STORED);
    case 'name-taken':
      return {
        code: 'NAME_TAKEN',
        message:
          refusal.heldWithoutId === undefined
            ? 'A theme with this name already exists'
            : `A file in the saved themes folder already holds this name but has no theme ID (${refusal.heldWithoutId.join(', ')}). Rename or remove that file.`,
      };
    case 'empty':
    case 'too-long':
    case 'invalid-chars':
      return conflict(THEME_STORED);
  }
}

function changeRefusal(
  code: RefusedThemeCode<SavedThemeConditionalUpdateResult>,
  seen: StoredTheme,
): SavedThemeRefusal {
  switch (code) {
    case 'lock-timeout':
      return themeStoreBusy(THEME_CHANGED);
    case 'precondition-failed':
      return staleTheme(THEME_CHANGED, seen);
    case 'not-found':
    case 'invalid-id':
      return themeNotFound();
    case 'ambiguous-id':
    case 'unsafe-target':
      return conflict(THEME_CHANGED);
  }
}

function deleteRefusal(
  code: RefusedThemeCode<SavedThemeConditionalDeleteResult>,
  seen: StoredTheme,
): SavedThemeRefusal {
  switch (code) {
    case 'lock-timeout':
      return themeStoreBusy(THEME_DELETED);
    case 'precondition-failed':
      return staleTheme(THEME_DELETED, seen);
    case 'invalid-id':
      return themeNotFound();
    case 'ambiguous-id':
    case 'unusable-theme':
      return conflict(THEME_DELETED);
  }
}

async function themeStoreWrite<T>(
  message: string,
  write: () => Promise<T>,
): Promise<SavedThemeAnswer<T, Unavailable>> {
  try {
    return answered(await write());
  } catch (error) {
    const code = boundedErrnoCode(error);
    if (code === undefined) throw error;
    return refused(unavailable(`${message} (${code})`, code, false));
  }
}

export function savedThemesInFolder(options: {
  readonly home: string;
  readonly lockTimeoutMs?: number;
}): SavedThemesInFolder {
  const { home, lockTimeoutMs } = options;
  const lookupTheme = (themeId: string): StoredTheme => {
    const found = lookupSavedTheme(themeId, { homedirOverride: home });
    return found.state === 'found' ? storedTheme(found.entry) : found;
  };
  const atThemeEtag = (themeId: string, ifMatch: string) => {
    const matches = (stored: StoredTheme) =>
      stored.state === 'usable' && stored.theme.etag === ifMatch;
    const seen: { state: StoredTheme } = { state: lookupTheme(themeId) };
    return {
      seen,
      fresh: matches(seen.state),
      precondition: () => {
        seen.state = lookupTheme(themeId);
        return matches(seen.state);
      },
    };
  };
  const readBack = (themeId: string): SavedThemeAnswer<LocalSettingsThemeRecord, Unusable> => {
    const stored = lookupTheme(themeId);
    return stored.state === 'usable'
      ? answered(stored.theme)
      : refused(themeReadBackRefusal(stored));
  };
  return {
    list: ({ cursor, limit, includeTotalCount }) => {
      const after = cursor === undefined ? undefined : themeAfterCursor(cursor);
      if (cursor !== undefined && after === undefined)
        return refused({ code: 'BAD_REQUEST', message: CURSOR_REFUSED });
      const scan = scanSavedThemes({
        homedirOverride: home,
        after,
        limit,
        compareIds: inThemeOrder,
      });
      if (scan.state === 'unreadable') return refused(themeStoreUnreadable(scan.code));
      if (scan.state === 'unsearchable')
        return refused(unavailable(THEMES_UNLISTABLE, undefined, false));
      const { items, unusable } = listedRows(scan.entries);
      const page: SavedThemeList = {
        items,
        unusable,
        nextCursor: scan.nextAfter === undefined ? null : themeCursor(scan.nextAfter),
      };
      if (includeTotalCount !== true) return answered(page);
      const everyTheme = scanSavedThemes({ homedirOverride: home });
      if (everyTheme.state === 'unreadable') return refused(themeStoreUnreadable(everyTheme.code));
      if (everyTheme.state === 'unsearchable')
        return refused(unavailable(THEMES_UNLISTABLE, undefined, false));
      return answered({ ...page, totalCount: listedRows(everyTheme.entries).items.length });
    },
    read: (themeId) => {
      const found = lookupSavedTheme(themeId, { homedirOverride: home });
      switch (found.state) {
        case 'found':
          return answered(listedRow(found.entry, themeId));
        case 'missing':
          return refused(themeNotFound());
        case 'unreadable':
          return refused(themeStoreUnreadable(found.code));
        case 'unsearchable':
          return refused(unavailable(THEME_UNSEARCHABLE, undefined, false));
      }
    },
    lookup: (themeId) => {
      const stored = lookupTheme(themeId);
      return stored.state === 'usable' ? answered(stored.theme) : refused(absentTheme(stored));
    },
    create: async (input) => {
      const written = await themeStoreWrite(THEME_STORED, () =>
        saveSavedTheme({
          name: input.name,
          scheme: { ...input.scheme, name: input.name.trim() },
          homedirOverride: home,
          lockTimeoutMs,
        }),
      );
      if (!written.ok) return written;
      if (!written.value.ok) return refused(createRefusal(written.value));
      return readBack(written.value.id);
    },
    update: async (input) => {
      const conditional = atThemeEtag(input.themeId, input.ifMatch);
      if (!conditional.fresh) return refused(staleTheme(THEME_CHANGED, conditional.seen.state));
      const written = await themeStoreWrite(THEME_CHANGED, () =>
        updateSavedTheme({
          id: input.themeId,
          scheme: input.scheme,
          homedirOverride: home,
          lockTimeoutMs,
          precondition: conditional.precondition,
        }),
      );
      if (!written.ok) return written;
      if (!written.value.ok)
        return refused(changeRefusal(written.value.code, conditional.seen.state));
      return readBack(input.themeId);
    },
    delete: async (input) => {
      const conditional = atThemeEtag(input.themeId, input.ifMatch);
      if (!conditional.fresh) return refused(staleTheme(THEME_DELETED, conditional.seen.state));
      const written = await themeStoreWrite(THEME_DELETED, () =>
        deleteSavedTheme({
          id: input.themeId,
          homedirOverride: home,
          lockTimeoutMs,
          precondition: conditional.precondition,
        }),
      );
      if (!written.ok) return written;
      if (!written.value.ok)
        return refused(deleteRefusal(written.value.code, conditional.seen.state));
      if (!written.value.existed) return refused(themeNotFound());
      const deleted = storedTheme({ ...written.value, id: input.themeId });
      if (deleted.state !== 'usable') return refused(absentTheme(deleted));
      return answered({ ...deleted.theme, kind: 'theme' as const, updatedAt: null });
    },
  };
}
