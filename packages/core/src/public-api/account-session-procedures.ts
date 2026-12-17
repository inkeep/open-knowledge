import * as z from 'zod';
import { procedure } from './define.ts';
import { causes } from './errors/causes/index.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { responseEnum } from './response-enum.ts';
import { responseUnion } from './response-union.ts';
import { CursorSchema, LimitSchema, NextCursorSchema, PAGE_PAGINATION } from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const SESSIONS_PERMISSION =
  'You can manage only your own sessions. Third-party apps receive `403` even with a valid access token.';

const SessionIdSchema = z.string().min(1).max(256).meta({
  description: 'Session ID. Pass it to `me_sessions_get` or `me_sessions_end`.',
});

const CurrentSchema = z
  .boolean()
  .meta({ description: 'Whether this is the session making the request.' });

const SessionCreatedAtSchema = timestampSchema(
  'When the session started: when the browser signed in or the app connected.',
);

const AppTrustSchema = responseEnum(['first_party', 'verified_domain', 'unverified'], {
  description:
    '`first_party`: OpenKnowledge Desktop (`ok-desktop`) or the CLI (`ok-cli`). `verified_domain`: serves its metadata at its `clientId` URL, proving only host control. `unverified`: self-registered; treat unknown values so. Third parties supply their own `name` and `icon`.',
});

const BrowserSessionSchema = z
  .object({
    kind: z.literal('browser').meta({ description: 'A browser signed in to your account.' }),
    id: SessionIdSchema,
    current: CurrentSchema,
    createdAt: SessionCreatedAtSchema,
    lastActiveAt: timestampSchema(
      'About when the browser last used your account. It can be up to a day behind.',
    ),
    expiresAt: timestampSchema('When the session ends unless it is refreshed.'),
    userAgent: z
      .string()
      .nullable()
      .meta({ description: 'The browser’s user agent at sign-in, or `null` if omitted.' }),
  })
  .meta({ id: 'BrowserSession', description: 'A browser signed in to your account.' });

const AppSessionSchema = z
  .object({
    kind: z.literal('app').meta({
      description:
        'A session for OpenKnowledge Desktop, the CLI or an MCP client. Each sign-in creates a separate session.',
    }),
    id: SessionIdSchema,
    current: CurrentSchema,
    createdAt: SessionCreatedAtSchema,
    lastActiveAt: timestampSchema(
      'About when the app last used your account, or when it connected. It can be up to 30 minutes behind.',
    ),
    expiresAt: timestampSchema('When the connection ends unless the app refreshes its access.'),
    clientId: z.string().meta({ description: 'The app’s OAuth client ID.' }),
    name: z.string().nullable().meta({ description: 'App name, or `null` if unnamed.' }),
    icon: z.string().nullable().meta({
      description: 'App icon URL, or `null` without a valid HTTPS URL.',
    }),
    trust: AppTrustSchema,
  })
  .meta({ id: 'AppSession', description: 'An app connected to your account.' });

const SessionSchema = responseUnion(
  z.discriminatedUnion('kind', [BrowserSessionSchema, AppSessionSchema]),
  {
    id: 'Session',
    description: 'A browser or app session on your account.',
  },
);

const EndedSessionSchema = responseUnion(
  z.discriminatedUnion('kind', [
    BrowserSessionSchema,
    AppSessionSchema,
    z
      .object({
        kind: z.literal('unlisted_app').meta({
          description: 'An app session that `me_sessions_list` did not show.',
        }),
        sessionId: SessionIdSchema.meta({ description: 'ID of the ended session.' }),
      })
      .meta({ id: 'UnlistedAppSession', description: 'An ended app session you could not list.' }),
  ]),
  {
    id: 'EndedSession',
    description:
      'The ended session as `me_sessions_get` returned it. An app session the list did not show returns only its `sessionId`.',
  },
);

const SessionListSchema = z
  .object({
    items: z.array(SessionSchema).meta({
      description: 'Sessions, newest first. Excludes browser sessions specific to a single brain.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'SessionList',
    description: 'One page of account sessions.',
  });

export const listMySessions = procedure(
  {
    method: 'GET',
    path: '/v1/me/sessions',
    operationId: 'me_sessions_list',
    summary: 'List your sessions',
    description:
      'Lists signed-in browsers and connected apps. Apps appear with a valid refresh token or a session created or renewed in the last 60 minutes. A refresh token for an unsupported resource excludes the app.',
  },
  {
    credentials: 'first-party-app',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    },
    permission: { requires: { kind: 'authenticated-account' }, text: SESSIONS_PERMISSION },
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(SessionListSchema);

export const getMySession = procedure(
  {
    method: 'GET',
    path: '/v1/me/sessions/{sessionId}',
    operationId: 'me_sessions_get',
    summary: 'Get a session',
    description: 'Returns one session from `me_sessions_list`.',
  },
  {
    credentials: 'first-party-app',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: `${SESSIONS_PERMISSION} Sessions on other accounts return \`404\`.`,
    },
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ sessionId: SessionIdSchema }))
  .output(SessionSchema);

export const endMySession = procedure(
  {
    method: 'DELETE',
    path: '/v1/me/sessions/{sessionId}',
    operationId: 'me_sessions_end',
    summary: 'End a session',
    description:
      'Signs out a browser or disconnects an app session, including an app `me_sessions_list` does not show. Disconnecting a third-party app also revokes saved approval; signing out a browser leaves apps connected. Brain access ends within 60 seconds, while signed asset links remain valid until expiry.',
  },
  {
    credentials: 'first-party-app',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: `${SESSIONS_PERMISSION} Sessions on other accounts return \`404\`.`,
    },
    stability: 'stable',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {}, ...causes('CURRENT_SESSION') })
  .input(z.strictObject({ sessionId: SessionIdSchema }))
  .output(EndedSessionSchema);
