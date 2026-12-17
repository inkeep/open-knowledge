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
  id: 'SessionAppTrust',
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
    name: z.string().nullable().meta({ description: 'The app’s name, or null when it has none.' }),
    icon: z.string().nullable().meta({
      description: 'HTTPS URL of the app’s icon, or `null` if the app provided no HTTPS URL.',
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
      'Lists signed-in browsers and connected apps. Excludes app sessions with refresh tokens for unsupported resources. Other active app sessions appear if they have a valid refresh token or were created or renewed in the last 60 minutes.',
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
    stability: 'beta',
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
    description:
      'Returns a session from `me_sessions_list`. Use it to confirm which session to end with `me_sessions_end`. Returns `404` for unknown, expired, ended or unlisted sessions.',
  },
  {
    credentials: 'first-party-app',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: `${SESSIONS_PERMISSION} Sessions on other accounts return \`404\`.`,
    },
    stability: 'alpha',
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
      'Signs out one browser or disconnects one app session, and returns the session. You can disconnect an unlisted app session until it expires. Signing out a browser leaves authorized apps connected. Disconnecting an app also revokes your saved approval unless the app is `ok-desktop` or `ok-cli`.\n\nBrain access ends within 60 seconds. Existing signed asset links work until they expire. Ending the current session returns `CURRENT_SESSION`. Sign out instead. Ending a session twice returns `404` on the second request.',
  },
  {
    credentials: 'first-party-app',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: `${SESSIONS_PERMISSION} Sessions on other accounts return \`404\`.`,
    },
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {}, ...causes('CURRENT_SESSION') })
  .input(z.strictObject({ sessionId: SessionIdSchema }))
  .output(EndedSessionSchema);
