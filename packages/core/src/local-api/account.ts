import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { responseUnion } from '../public-api/response-union.ts';
import { nullableEmailSchema } from '../public-api/string-formats.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_ACCOUNT_PATH = '/v1/local/account';

const cloudOrigin = z.string().meta({
  description: 'Origin of the cloud server used by the desktop app.',
});

export const LocalAccountSchema = responseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z
          .literal('signed_out')
          .meta({ description: '`signed_out`: no account is signed in.' }),
        cloudOrigin,
      })
      .meta({
        id: 'LocalSignedOutAccount',
        description: 'No account is signed in to the Cloud server on this computer.',
      }),
    z
      .object({
        kind: z.literal('signed_in').meta({ description: '`signed_in`: an account is signed in.' }),
        cloudOrigin,
        accountId: z.string().meta({
          description: 'The `id` returned by `GET /v1/me`.',
        }),
        email: nullableEmailSchema('Email address for display, or `null` if unavailable.'),
        saved: z.boolean().meta({
          description:
            'Whether the sign-in persists across restarts. If the system keyring is unavailable, the session may exist only in memory.',
        }),
      })
      .meta({
        id: 'LocalSignedInAccount',
        description: 'The account signed in on this computer.',
      }),
  ]),
  { id: 'LocalAccount' },
);

export type LocalAccount = z.infer<typeof LocalAccountSchema>;

export const getLocalAccount = procedure(
  {
    method: 'GET',
    path: LOCAL_ACCOUNT_PATH,
    operationId: 'local_account_get',
    summary: 'Show who is signed in',
    description:
      'Returns the current or saved account, even offline. If the system keyring is temporarily unavailable, the API returns `503` (`cloud_unreachable`). This does not mean the user signed out.',
    tags: ['Account'],
  },
  { permission: localEndpoint('cloud_unreachable'), stability: 'stable', effect: 'read' },
).output(LocalAccountSchema);
