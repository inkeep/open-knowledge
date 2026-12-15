import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { closedResponseUnion } from '../public-api/response-union.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_CLOUD_RELEASE_PATH = '/v1/local/cloud-release';

export const LocalCloudReleaseSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('current') }).meta({
      id: 'LocalCurrentCloudRelease',
      description:
        'The app meets the minimum version, the server specifies no minimum or the build has no release version.',
    }),
    z
      .object({
        kind: z.literal('outdated'),
        appVersion: z.string().meta({
          description: 'Desktop app version reported to the server.',
        }),
        minAppVersion: z.string().meta({
          description: 'Minimum supported app version.',
        }),
      })
      .meta({
        id: 'LocalOutdatedCloudRelease',
        description: 'The app is older than the minimum supported version.',
      }),
    z.object({ kind: z.literal('unknown') }).meta({
      id: 'LocalUnknownCloudRelease',
      description: 'The Cloud release record could not be read.',
    }),
  ]),
);

export type LocalCloudRelease = z.infer<typeof LocalCloudReleaseSchema>;

export const getLocalCloudRelease = procedure(
  {
    method: 'GET',
    path: LOCAL_CLOUD_RELEASE_PATH,
    operationId: 'local_cloudRelease_get',
    summary: 'Check desktop app compatibility',
    description:
      'Checks desktop compatibility without signing in. `current` means the app can connect. `outdated` includes the installed and minimum supported versions. `unknown` means the release record is unavailable. Cloud writes from outdated apps return `409`.',
    tags: ['Cloud release'],
  },
  { permission: localEndpoint(), stability: 'alpha', effect: 'read' },
).output(LocalCloudReleaseSchema);
