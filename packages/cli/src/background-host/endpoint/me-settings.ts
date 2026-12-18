import type { OutgoingHttpHeaders } from 'node:http';
import {
  type LocalEndpointState,
  type LocalMySettings,
  LocalMySettingsSchema,
  type LocalSettingsThemeDelete,
  type LocalSettingsThemeDeleted,
  LocalSettingsThemeDeleteInputSchema,
  LocalSettingsThemeGetSchema,
  type LocalSettingsThemeList,
  type LocalSettingsThemeUpdate,
  LocalSettingsThemeUpdateSchema,
} from '@inkeep/openknowledge-core/local-api';
import { PAGE_LIMIT_DEFAULT } from '@inkeep/openknowledge-core/public-api';
import type { BackgroundHostPaths } from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  createSettingsService,
  type SettingsAnswer,
  type SettingsChange,
  type SettingsChangeIssue,
  savedThemeIdsInUse,
  settingsChangeSchema,
} from '@inkeep/openknowledge-core/settings';
import {
  type LocalSettingsThemeResource,
  type SettingsThemeCreate,
  SettingsThemeCreateSchema,
  SettingsThemeListInputSchema,
} from '@inkeep/openknowledge-core/user-settings-api';
import {
  type SavedThemeList,
  type SavedThemeRefusal,
  type SavedThemeRow,
  type SavedThemesInFolder,
  type SettingsFileStore,
  savedThemesInFolder,
} from '@inkeep/openknowledge-server';
import type { LocalEndpointLogEvent } from './local-endpoint.ts';
import { watchSettingsFile } from './settings-file-watch.ts';

export type MySettingsChange = SettingsChange<AccountSettingsList>;

export type MySettingsRead =
  | { readonly kind: 'settings'; readonly settings: LocalMySettings }
  | { readonly kind: 'state'; readonly state: 'cloud_unreachable' };

export type MySettingsChanged =
  | { readonly kind: 'settings'; readonly settings: LocalMySettings }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] }
  | { readonly kind: 'unreadable'; readonly message: string }
  | { readonly kind: 'state'; readonly state: LocalEndpointState }
  | {
      readonly kind: 'cloud-answer';
      readonly status: number;
      readonly headers: OutgoingHttpHeaders;
      readonly body: Buffer;
    };

export type MyThemeWrite =
  | { readonly kind: 'create'; readonly input: SettingsThemeCreate }
  | { readonly kind: 'replace'; readonly input: LocalSettingsThemeUpdate }
  | { readonly kind: 'delete'; readonly input: LocalSettingsThemeDelete };

export interface MyThemesPage {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  readonly includeTotalCount?: boolean;
}

export type MyThemesListed =
  | { readonly kind: 'list'; readonly list: LocalSettingsThemeList }
  | { readonly kind: 'refused'; readonly refusal: SavedThemeRefusal }
  | { readonly kind: 'state'; readonly state: 'cloud_unreachable' }
  | {
      readonly kind: 'cloud-answer';
      readonly status: number;
      readonly headers: OutgoingHttpHeaders;
      readonly body: Buffer;
    };

export type MyThemeRead =
  | { readonly kind: 'row'; readonly row: SavedThemeRow }
  | {
      readonly kind: 'refused';
      readonly refusal: Extract<
        SavedThemeRefusal,
        { readonly code: 'NOT_FOUND' | 'SERVICE_UNAVAILABLE' }
      >;
    }
  | { readonly kind: 'state'; readonly state: 'cloud_unreachable' };

export type MyThemeWritten =
  | {
      readonly kind: 'written';
      readonly status: 200 | 201;
      readonly value: LocalSettingsThemeResource | LocalSettingsThemeDeleted;
    }
  | { readonly kind: 'refused'; readonly refusal: SavedThemeRefusal }
  | { readonly kind: 'state'; readonly state: LocalEndpointState }
  | {
      readonly kind: 'cloud-answer';
      readonly status: number;
      readonly headers: OutgoingHttpHeaders;
      readonly body: Buffer;
    };

export interface LocalEndpointMySettings {
  read(): Promise<MySettingsRead>;
  change(change: MySettingsChange): Promise<MySettingsChanged>;
  listThemes(page: MyThemesPage): Promise<MyThemesListed>;
  readTheme(themeId: string): Promise<MyThemeRead>;
  writeTheme(write: MyThemeWrite): Promise<MyThemeWritten>;
}

export type CheckedMySettingsChange =
  | { readonly kind: 'change'; readonly change: MySettingsChange }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] };

export function issuesOf(
  issues: readonly { readonly message: string; readonly path: readonly PropertyKey[] }[],
): SettingsChangeIssue[] {
  return issues.map(({ message, path }) => ({
    message,
    path: path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
  }));
}

const MY_SETTINGS_CHANGE = settingsChangeSchema(ACCOUNT_SETTINGS);

export function checkMySettingsChange(request: unknown): CheckedMySettingsChange {
  const parsed = MY_SETTINGS_CHANGE.safeParse(request);
  if (parsed.success) return { kind: 'change', change: parsed.data };
  return { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
}

export type CheckedMyThemeId =
  | { readonly kind: 'theme'; readonly themeId: string }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] };

export function checkMyThemeId(themeId: string): CheckedMyThemeId {
  const parsed = LocalSettingsThemeGetSchema.safeParse({ themeId });
  return parsed.success
    ? { kind: 'theme', themeId: parsed.data.themeId }
    : { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
}

export type CheckedMyThemesPage =
  | { readonly kind: 'page'; readonly page: MyThemesPage }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] };

export function checkMyThemesPage(query: string): CheckedMyThemesPage {
  const asked = Object.fromEntries(new URLSearchParams(query));
  const parsed = SettingsThemeListInputSchema.safeParse(asked);
  if (!parsed.success) return { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
  const { cursor, limit, includeTotalCount } = parsed.data;
  return {
    kind: 'page',
    page: { cursor, limit: 'limit' in asked ? limit : undefined, includeTotalCount },
  };
}

export type CheckedMyThemeWrite =
  | { readonly kind: 'write'; readonly write: MyThemeWrite }
  | { readonly kind: 'invalid'; readonly issues: readonly SettingsChangeIssue[] };

export function checkMyThemeWrite(
  kind: MyThemeWrite['kind'],
  themeId: string | undefined,
  request: unknown,
  query: string,
): CheckedMyThemeWrite {
  const body = typeof request === 'object' && request !== null ? request : {};
  switch (kind) {
    case 'create': {
      const parsed = SettingsThemeCreateSchema.safeParse(request);
      return parsed.success
        ? { kind: 'write', write: { kind, input: parsed.data } }
        : { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
    }
    case 'replace': {
      const parsed = LocalSettingsThemeUpdateSchema.safeParse({ ...body, themeId });
      return parsed.success
        ? { kind: 'write', write: { kind, input: parsed.data } }
        : { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
    }
    case 'delete': {
      const parsed = LocalSettingsThemeDeleteInputSchema.safeParse({
        params: { themeId },
        query: Object.fromEntries(new URLSearchParams(query)),
        body: request,
      });
      return parsed.success
        ? { kind: 'write', write: { kind, input: { ...parsed.data.params, ...parsed.data.query } } }
        : { kind: 'invalid', issues: issuesOf(parsed.error.issues) };
    }
  }
}

function withThemesInUse(
  settings: SettingsAnswer<AccountSettingsList>,
  themes: SavedThemesInFolder,
): LocalMySettings {
  const savedThemesInUse = savedThemeIdsInUse(settings.settings).flatMap((themeId) => {
    const found = themes.lookup(themeId);
    return found.ok ? [found.value] : [];
  });
  return LocalMySettingsSchema.parse({ ...settings, savedThemesInUse });
}

export interface ThisComputersSettings extends LocalEndpointMySettings {
  readForSignIn(): Promise<SettingsAnswer<AccountSettingsList>>;
  read(): Promise<{ readonly kind: 'settings'; readonly settings: LocalMySettings }>;
  listThemes(
    page: MyThemesPage,
  ): Promise<
    | { readonly kind: 'list'; readonly list: SavedThemeList }
    | Extract<MyThemesListed, { readonly kind: 'refused' }>
  >;
  readTheme(themeId: string): Promise<Exclude<MyThemeRead, { readonly kind: 'state' }>>;
  writeTheme(
    write: MyThemeWrite,
  ): Promise<Extract<MyThemeWritten, { readonly kind: 'written' | 'refused' }>>;
  close(): void;
}

export function createThisComputersSettings(options: {
  readonly paths: BackgroundHostPaths;
  readonly store: SettingsFileStore;
  readonly changed: () => void;
  readonly event: (fields: LocalEndpointLogEvent, message: string) => void;
}): ThisComputersSettings {
  const service = createSettingsService({
    settings: ACCOUNT_SETTINGS,
    store: options.store,
  });
  const themes = savedThemesInFolder({ home: options.paths.home });
  const fileWatch = watchSettingsFile(options.store.path, options.changed, options.event);
  const written = (
    value: LocalSettingsThemeResource | LocalSettingsThemeDeleted,
    status: 200 | 201,
  ): Extract<MyThemeWritten, { readonly kind: 'written' }> => {
    options.changed();
    return { kind: 'written', status, value };
  };
  return {
    readForSignIn: () => service.read({ canChange: true }),
    read: async () => ({
      kind: 'settings',
      settings: withThemesInUse(await service.read({ canChange: true }), themes),
    }),
    change: async (change) => {
      const outcome = await service.change(change);
      switch (outcome.kind) {
        case 'stored':
          options.changed();
          return { kind: 'settings', settings: withThemesInUse(outcome.answer, themes) };
        case 'unchanged':
          return { kind: 'settings', settings: withThemesInUse(outcome.answer, themes) };
        case 'invalid':
          return { kind: 'invalid', issues: outcome.issues };
        case 'unreadable':
          return { kind: 'unreadable', message: outcome.unreadable.message };
      }
    },
    listThemes: async (page) => {
      const listed = themes.list({
        cursor: page.cursor,
        limit: page.limit ?? PAGE_LIMIT_DEFAULT,
        includeTotalCount: page.includeTotalCount === true,
      });
      return listed.ok
        ? { kind: 'list', list: listed.value }
        : { kind: 'refused', refusal: listed.refusal };
    },
    readTheme: async (themeId) => {
      const read = themes.read(themeId);
      return read.ok
        ? { kind: 'row', row: read.value }
        : { kind: 'refused', refusal: read.refusal };
    },
    writeTheme: async (write) => {
      switch (write.kind) {
        case 'create': {
          const created = await themes.create(write.input);
          return created.ok
            ? written(created.value, 201)
            : { kind: 'refused', refusal: created.refusal };
        }
        case 'replace': {
          const updated = await themes.update(write.input);
          return updated.ok
            ? written(updated.value, 200)
            : { kind: 'refused', refusal: updated.refusal };
        }
        case 'delete': {
          const deleted = await themes.delete(write.input);
          return deleted.ok
            ? written(deleted.value, 200)
            : { kind: 'refused', refusal: deleted.refusal };
        }
      }
    },
    close: () => fileWatch.close(),
  };
}
