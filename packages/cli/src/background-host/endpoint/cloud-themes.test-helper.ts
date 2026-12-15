import { randomUUID } from 'node:crypto';
import {
  getPublicApiMeta,
  publicApiContract,
  type TimeIdValues,
  timeIdOrder,
} from '@inkeep/openknowledge-core/public-api';
import {
  type SavedThemeScheme,
  savedThemeSchemeAnswer,
} from '@inkeep/openknowledge-core/schemas/api';
import { deriveSavedThemeName } from '@inkeep/openknowledge-core/theme/theme-plugins';
import {
  SETTINGS_THEME_SCHEMA_VERSION,
  SETTINGS_THEMES_PER_ACCOUNT,
  type SettingsTheme,
  SettingsThemeCreateSchema,
  SettingsThemeIfMatchSchema,
  SettingsThemeListInputSchema,
  SettingsThemeUpdateSchema,
} from '@inkeep/openknowledge-core/user-settings-api';
import {
  type PublicApiErrorData,
  publicApiBodyTooLargeResponse,
  publicApiErrorEnvelope,
} from '@inkeep/openknowledge-server/public-api-handler';
import { z } from 'zod';
import type { CloudCall, CloudReply } from './cloud-stand-in.test-helper.ts';

const THEMES_PATH = '/v1/me/settings/themes';

const ME_ROUTES_BODY_BYTES = 16 * 1024;

const UpdateBody = SettingsThemeUpdateSchema.extend({ ifMatch: SettingsThemeIfMatchSchema });

const DeleteQuery = z.strictObject({ ifMatch: SettingsThemeIfMatchSchema });

interface StoredTheme {
  readonly scheme: SavedThemeScheme;
  readonly storageRevision: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SavedThemesInTheCloud {
  isThemeCall(call: Pick<CloudCall, 'method' | 'target'>): boolean;
  isThemeWrite(call: Pick<CloudCall, 'method' | 'target'>): boolean;
  records(ids: readonly string[]): SettingsTheme[];
  answer(call: CloudCall, reply: CloudReply): Promise<void>;
}

function pathOf(target: string): string {
  return target.split('?', 1)[0] ?? target;
}

const THEME_ORDER = timeIdOrder(
  getPublicApiMeta(publicApiContract.me.settings.themes.list)?.defaultOrder,
);

function pageOf(
  target: string,
): { readonly after: TimeIdValues | undefined; readonly limit: number } | undefined {
  const input = SettingsThemeListInputSchema.safeParse(
    Object.fromEntries(new URLSearchParams(target.slice(pathOf(target).length + 1))),
  );
  if (!input.success) return undefined;
  const { cursor, limit } = input.data;
  if (cursor === undefined) return { after: undefined, limit };
  try {
    const [at, id] = z
      .tuple([z.number().int().nonnegative(), z.string().min(1)])
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return { after: { at, id }, limit };
  } catch {
    return undefined;
  }
}

function positionOf(id: string, stored: StoredTheme): TimeIdValues {
  return { at: Date.parse(stored.createdAt), id };
}

function themeIdOf(target: string): string | undefined {
  const prefix = `${THEMES_PATH}/`;
  if (!target.startsWith(prefix)) return undefined;
  const segment = target.slice(prefix.length);
  return segment === '' || segment.includes('/') ? undefined : decodeURIComponent(segment);
}

function refuse(
  reply: CloudReply,
  code: 'BAD_REQUEST' | 'CONFLICT' | 'NOT_FOUND' | 'PRECONDITION_FAILED' | 'NAME_TAKEN',
  message: string,
  data?: PublicApiErrorData,
): void {
  const refused = publicApiErrorEnvelope(code, message, { defined: true }, data);
  reply.send(refused.status, refused.body, refused.headers);
}

function answerJson(reply: CloudReply, status: number, value: unknown): void {
  reply.send(status, JSON.stringify(value), { 'content-type': 'application/json' });
}

export function savedThemesInTheCloud(accountId: string): SavedThemesInTheCloud {
  const themes = new Map<string, StoredTheme>();
  const record = (id: string, stored: StoredTheme): SettingsTheme => ({
    kind: 'theme',
    schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
    id,
    etag: `"${accountId}.${id}.${stored.storageRevision}"`,
    scheme: savedThemeSchemeAnswer(stored.scheme),
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  });
  const isThemeCall = (call: Pick<CloudCall, 'method' | 'target'>) =>
    (pathOf(call.target) === THEMES_PATH && (call.method === 'GET' || call.method === 'POST')) ||
    (themeIdOf(pathOf(call.target)) !== undefined &&
      (call.method === 'GET' || call.method === 'PATCH' || call.method === 'DELETE'));
  const bodyOf = (call: CloudCall): unknown => JSON.parse(call.body.toString('utf8'));
  return {
    isThemeCall,
    isThemeWrite: (call) => isThemeCall(call) && call.method !== 'GET',
    records: (ids) =>
      ids.flatMap((id) => {
        const stored = themes.get(id);
        return stored === undefined ? [] : [record(id, stored)];
      }),
    answer: async (call, reply) => {
      if (call.body.byteLength > ME_ROUTES_BODY_BYTES) {
        const tooLarge = publicApiBodyTooLargeResponse(ME_ROUTES_BODY_BYTES);
        reply.send(tooLarge.status, await tooLarge.text(), Object.fromEntries(tooLarge.headers));
        return;
      }
      if (pathOf(call.target) === THEMES_PATH && call.method === 'GET') {
        const page = pageOf(call.target);
        if (page === undefined) return refuse(reply, 'BAD_REQUEST', 'Input validation failed');
        const { after } = page;
        const following = [...themes]
          .map(([id, stored]) => ({ id, stored, position: positionOf(id, stored) }))
          .filter(({ position }) => after === undefined || THEME_ORDER.compare(position, after) > 0)
          .sort((left, right) => THEME_ORDER.compare(left.position, right.position));
        const listed = following.slice(0, page.limit);
        const last = listed.at(-1);
        answerJson(reply, 200, {
          items: listed.map(({ id, stored }) => record(id, stored)),
          unusable: [],
          nextCursor:
            following.length > listed.length && last !== undefined
              ? Buffer.from(JSON.stringify([last.position.at, last.id])).toString('base64url')
              : null,
        });
        return;
      }
      if (pathOf(call.target) === THEMES_PATH && call.method === 'POST') {
        const input = SettingsThemeCreateSchema.safeParse(bodyOf(call));
        if (!input.success) return refuse(reply, 'BAD_REQUEST', 'Input validation failed');
        const derived = deriveSavedThemeName(input.data.name);
        if (!derived.ok) return refuse(reply, 'CONFLICT', 'The theme could not be stored');
        if (themes.size >= SETTINGS_THEMES_PER_ACCOUNT)
          return answerJson(reply, 409, {
            defined: true,
            code: 'ACCOUNT_LIMIT',
            message: `You have ${SETTINGS_THEMES_PER_ACCOUNT} themes, the most an account can keep. Delete one before creating another.`,
            data: { limit: 'themes', maximum: SETTINGS_THEMES_PER_ACCOUNT },
          });
        if (themes.has(derived.id))
          return refuse(reply, 'NAME_TAKEN', 'A theme with this name already exists');
        const now = new Date().toISOString();
        const stored: StoredTheme = {
          scheme: { ...input.data.scheme, name: input.data.name.trim() },
          storageRevision: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        themes.set(derived.id, stored);
        answerJson(reply, 201, record(derived.id, stored));
        return;
      }
      const themeId = themeIdOf(pathOf(call.target));
      const current = themeId === undefined ? undefined : themes.get(themeId);
      if (themeId === undefined || current === undefined)
        return refuse(reply, 'NOT_FOUND', 'Theme not found');
      if (call.method === 'GET') {
        answerJson(reply, 200, record(themeId, current));
        return;
      }
      const etag = record(themeId, current).etag;
      if (call.method === 'PATCH') {
        const input = UpdateBody.safeParse(bodyOf(call));
        if (!input.success) return refuse(reply, 'BAD_REQUEST', 'Input validation failed');
        if (input.data.ifMatch !== etag)
          return refuse(reply, 'PRECONDITION_FAILED', 'Precondition Failed', { etag });
        const stored: StoredTheme = {
          ...current,
          scheme: input.data.scheme,
          storageRevision: randomUUID(),
          updatedAt: new Date().toISOString(),
        };
        themes.set(themeId, stored);
        answerJson(reply, 200, record(themeId, stored));
        return;
      }
      const input = DeleteQuery.safeParse(
        Object.fromEntries(new URLSearchParams(call.target.slice(pathOf(call.target).length + 1))),
      );
      if (!input.success || call.body.byteLength > 0)
        return refuse(reply, 'BAD_REQUEST', 'Input validation failed');
      if (input.data.ifMatch !== etag)
        return refuse(reply, 'PRECONDITION_FAILED', 'Precondition Failed', { etag });
      themes.delete(themeId);
      answerJson(reply, 200, record(themeId, current));
    },
  };
}
