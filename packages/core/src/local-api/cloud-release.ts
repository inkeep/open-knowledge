import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { responseUnion } from '../public-api/response-union.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_CLOUD_RELEASE_PATH = '/v1/local/cloud-release';

export const LocalCloudReleaseSchema = responseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('current').meta({ description: 'No app update is required to connect.' }),
      })
      .meta({
        id: 'LocalCurrentCloudRelease',
        description:
          'The app meets the minimum version, the server specifies no minimum or the build has no release version.',
      }),
    z
      .object({
        kind: z
          .literal('outdated')
          .meta({ description: 'Update to at least `minAppVersion` before writing to the cloud.' }),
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
    z
      .object({
        kind: z
          .literal('unavailable')
          .meta({ description: 'The Cloud release record was unavailable.' }),
      })
      .meta({
        id: 'LocalUnavailableCloudRelease',
        description: 'The Cloud release record could not be read.',
      }),
  ]),
  { id: 'LocalCloudRelease' },
);

export type LocalCloudRelease = z.infer<typeof LocalCloudReleaseSchema>;

export const getLocalCloudRelease = procedure(
  {
    method: 'GET',
    path: LOCAL_CLOUD_RELEASE_PATH,
    operationId: 'local_cloudRelease_get',
    summary: 'Check desktop app compatibility',
    description:
      'Checks desktop compatibility without signing in. `current` means the app can connect. `outdated` includes the installed and minimum supported versions. `unavailable` means the release record is unavailable.',
    tags: ['Cloud release'],
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'read' },
).output(LocalCloudReleaseSchema);
