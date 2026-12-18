import {
  LOCAL_ENDPOINT_STATE_HEADER,
  LOCAL_ME_SETTINGS_THEMES_PATH,
  type LocalSettingsThemeList,
  LocalSettingsThemeListSchema,
} from '@inkeep/openknowledge-core/local-api';
import { newestFirst, timeIdOrder } from '@inkeep/openknowledge-core/public-api';
import { deriveSavedThemeName } from '@inkeep/openknowledge-core/theme/theme-plugins';
import {
  type LocalSettingsThemeResource,
  LocalSettingsThemeResourceSchema,
  SETTINGS_THEMES_PER_ACCOUNT,
  type SettingsTheme,
  SettingsThemeListSchema,
  SettingsThemeSchema,
} from '@inkeep/openknowledge-core/user-settings-api';
import { expect } from 'vitest';
import type { PageSession } from './page-stand-in.test-helper.ts';

export interface ThemeAnswer {
  readonly status: number;
  readonly state?: string | string[] | undefined;
  readonly json: unknown;
}

export type ThemePageQuery = Readonly<Record<string, string>>;

export interface SavedThemesUnderTest {
  list(query?: ThemePageQuery): Promise<ThemeAnswer>;
  get(themeId: string): Promise<ThemeAnswer>;
  create(body: unknown): Promise<ThemeAnswer>;
  update(themeId: string, body: unknown): Promise<ThemeAnswer>;
  delete(themeId: string, ifMatch: string): Promise<ThemeAnswer>;
}

export interface ThemeRecordReaders {
  readonly theme: { parse(value: unknown): LocalSettingsThemeResource };
  readonly list: { parse(value: unknown): LocalSettingsThemeList };
  deleted(theme: LocalSettingsThemeResource): unknown;
}

export const THIS_COMPUTERS_THEME_RECORDS: ThemeRecordReaders = {
  theme: LocalSettingsThemeResourceSchema,
  list: LocalSettingsThemeListSchema,
  deleted: (theme) => ({
    ...theme,
    kind: 'theme',
    updatedAt: theme.createdAt === null ? null : expect.any(String),
  }),
};

export const THE_ACCOUNTS_THEME_RECORDS: ThemeRecordReaders = {
  theme: SettingsThemeSchema,
  list: SettingsThemeListSchema,
  deleted: (theme) => theme,
};

export function heldOnThisComputer({
  kind: _kind,
  updatedAt: _updatedAt,
  ...theme
}: SettingsTheme): LocalSettingsThemeResource {
  return theme;
}

export const themeScheme = (name: string) => ({
  name,
  variant: 'dark',
  palette: Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => [
      `base${index.toString(16).padStart(2, '0').toUpperCase()}`,
      '#112233',
    ]),
  ),
});

export const themeInput = (name: string) => ({
  schemaVersion: 1,
  name,
  scheme: themeScheme(name),
});

function asJson(body: string): unknown {
  return body === '' ? undefined : JSON.parse(body);
}

export function withThemePageQuery(path: string, query: ThemePageQuery | undefined): string {
  const search = new URLSearchParams(query).toString();
  return search === '' ? path : `${path}?${search}`;
}

export function savedThemesThroughTheEndpoint(page: PageSession): SavedThemesUnderTest {
  const send = async (method: string, path: string, body?: unknown): Promise<ThemeAnswer> => {
    const answer = await page.request({
      method,
      path,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return {
      status: answer.status,
      state: answer.headers[LOCAL_ENDPOINT_STATE_HEADER],
      json: asJson(answer.body),
    };
  };
  const at = (themeId: string) => `${LOCAL_ME_SETTINGS_THEMES_PATH}/${encodeURIComponent(themeId)}`;
  return {
    list: (query) => send('GET', withThemePageQuery(LOCAL_ME_SETTINGS_THEMES_PATH, query)),
    get: (themeId) => send('GET', at(themeId)),
    create: (body) => send('POST', LOCAL_ME_SETTINGS_THEMES_PATH, body),
    update: (themeId, body) => send('PUT', at(themeId), body),
    delete: (themeId, ifMatch) => send('DELETE', withThemePageQuery(at(themeId), { ifMatch })),
  };
}

const refusal = (status: number, code: string, message?: string, data?: unknown) => ({
  status,
  json: expect.objectContaining({
    code,
    ...(message === undefined ? {} : { message }),
    ...(data === undefined ? {} : { data }),
  }),
});

export async function expectTheFamilysThemeAnswers(
  themes: SavedThemesUnderTest,
  records: ThemeRecordReaders,
): Promise<void> {
  const name = 'Harbour Dusk';
  const derived = deriveSavedThemeName(name);
  if (!derived.ok) throw new Error('the scenario’s theme name gives no ID');

  const created = await themes.create({
    schemaVersion: 1,
    scheme: { ...themeScheme(`  ${name} `), author: 'Original author' },
  });
  expect(created.status).toBe(201);
  const theme = records.theme.parse(created.json);
  expect(theme.id).toBe(derived.id);
  expect(theme.scheme).toMatchObject({ name, author: 'Original author' });

  expect(await themes.create({ ...themeInput('Other'), name: `  ${name} ` })).toMatchObject(
    refusal(409, 'NAME_TAKEN', 'A theme with this name already exists'),
  );
  expect(
    await themes.create({ schemaVersion: 1, scheme: themeScheme('a'.repeat(201)) }),
  ).toMatchObject({ status: 400 });

  const listed = await themes.list();
  expect(listed.status).toBe(200);
  expect(records.list.parse(listed.json).items).toEqual([theme]);
  const read = await themes.get(theme.id);
  expect(read.status).toBe(200);
  expect(read.json).toEqual(records.list.parse(listed.json).items[0]);

  const changed = await themes.update(theme.id, {
    schemaVersion: 1,
    ifMatch: theme.etag,
    scheme: themeScheme('Harbour Night'),
  });
  expect(changed.status).toBe(200);
  const updated = records.theme.parse(changed.json);
  expect(updated).toMatchObject({ id: theme.id, scheme: { name: 'Harbour Night', author: null } });
  expect(updated.etag).toMatch(/^"[^"]+"$/);
  expect(updated.etag).not.toBe(theme.etag);

  const stale = refusal(412, 'PRECONDITION_FAILED', undefined, {
    etag: updated.etag,
    type: 'urn:openknowledge:error:precondition-failed',
  });
  expect(
    await themes.update(theme.id, {
      schemaVersion: 1,
      ifMatch: theme.etag,
      scheme: themeScheme('Harbour Noon'),
    }),
  ).toMatchObject(stale);
  expect(await themes.delete(theme.id, theme.etag)).toMatchObject(stale);

  expect((await themes.get(theme.id)).json).toEqual(updated);
  expect(await themes.delete(theme.id, updated.etag)).toMatchObject({
    status: 200,
    json: records.deleted(updated),
  });
  expect(await themes.delete(theme.id, updated.etag)).toMatchObject(
    refusal(404, 'NOT_FOUND', 'Theme not found'),
  );
  expect(
    await themes.update(theme.id, {
      schemaVersion: 1,
      ifMatch: updated.etag,
      scheme: themeScheme('Harbour Noon'),
    }),
  ).toMatchObject(refusal(404, 'NOT_FOUND', 'Theme not found'));

  expect(await themes.get(theme.id)).toMatchObject(refusal(404, 'NOT_FOUND', expect.any(String)));

  const after = await themes.list();
  expect(records.list.parse(after.json).items).toEqual([]);
}

export async function expectTheAccountThemeAnswers(
  themes: SavedThemesUnderTest,
  fillAccount: (names: readonly string[]) => Promise<void>,
  records: ThemeRecordReaders,
): Promise<void> {
  await expectTheFamilysThemeAnswers(themes, records);
  const names = Array.from(
    { length: SETTINGS_THEMES_PER_ACCOUNT },
    (_, index) => `Stored ${index}`,
  );
  await fillAccount(names);
  expect(await themes.create(themeInput('One more'))).toMatchObject(refusal(409, 'ACCOUNT_LIMIT'));
  const firstPage = records.list.parse((await themes.list()).json);
  expect(firstPage.items).toHaveLength(50);
  expect(firstPage.nextCursor).toEqual(expect.any(String));
  await expectThemePages(
    themes,
    records,
    names.map((name) => {
      const derived = deriveSavedThemeName(name);
      if (!derived.ok) throw new Error('the scenario’s theme name gives no ID');
      return derived.id;
    }),
  );
}

export async function expectThemePages(
  themes: SavedThemesUnderTest,
  records: ThemeRecordReaders,
  ids: readonly string[],
): Promise<void> {
  const limit = 100;
  const listed: { readonly id: string; readonly createdAt: string | null }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const answer = await themes.list({
      ...(cursor === undefined ? {} : { cursor }),
      limit: String(limit),
    });
    expect(answer.status).toBe(200);
    const page = records.list.parse(answer.json);
    expect(page.unusable).toEqual([]);
    listed.push(...page.items.map(({ id, createdAt }) => ({ id, createdAt })));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor !== undefined);
  expect(pages).toBe(Math.max(1, Math.ceil(ids.length / limit)));
  const position = ({ id, createdAt }: (typeof listed)[number]) => ({
    id,
    at: createdAt === null ? null : Date.parse(createdAt),
  });
  const { compare } = timeIdOrder(newestFirst());
  expect(listed.map(({ id }) => id)).toEqual(
    listed.toSorted((left, right) => compare(position(left), position(right))).map(({ id }) => id),
  );
  expect(listed.map(({ id }) => id).toSorted()).toEqual([...ids].sort());
  for (const foreign of ['saved-stored-1', 'not a cursor'])
    expect(await themes.list({ cursor: foreign })).toMatchObject(refusal(400, 'BAD_REQUEST'));
  expect(await themes.list({ limit: '101' })).toMatchObject(refusal(400, 'BAD_REQUEST'));
}
