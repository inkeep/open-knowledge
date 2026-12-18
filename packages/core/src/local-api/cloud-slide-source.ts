import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { errorWithProblemTypeOnly } from '../public-api/errors/type-field.ts';
import { BadRequestDetailsSchema } from '../public-api/input-validation-issues.ts';
import { NotFoundResourceSchema } from '../public-api/schemas.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { SlideSourceETagSchema } from '../slide-preview-diagnostic.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_CLOUD_SLIDE_SOURCE_PATH = '/v1/local/cloud-slide-source';

export const LocalCloudSlideSourceQuerySchema = z.strictObject({
  brainId: ResourceIdSchemas.brain.meta({
    description: 'Cloud brain ID only. Use the ID of the brain containing the deck.',
  }),
  documentId: ResourceIdSchemas.document.meta({ description: 'The deck’s document ID.' }),
});

export type LocalCloudSlideSourceQuery = z.infer<typeof LocalCloudSlideSourceQuerySchema>;

const headers = z.object({ etag: SlideSourceETagSchema });

export const getLocalCloudSlideSource = procedure(
  {
    method: 'GET',
    outputStructure: 'detailed',
    path: LOCAL_CLOUD_SLIDE_SOURCE_PATH,
    operationId: 'local_cloudSlideSource_get',
    summary: 'Read a Cloud deck’s slide source',
    description:
      'Fetches the deck with the signed-in account and returns the cloud response. A `200` includes the source and its `ETag`. A `304` means your copy is current. Check `data.diagnostic` for decks the preview refuses.\n\nThe local endpoint checks access, requires a brain ID and a document ID (`400`), and reports local errors in `openknowledge-local-state`.',
    tags: ['Cloud slide source'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'stable',
    effect: 'read',
    headers: [
      {
        name: 'if-none-match',
        description:
          'ETag of your cached source. If it still matches, the server returns `304` with no body.',
      },
      {
        name: 'openknowledge-slide-assets',
        description:
          'Send the previous `assetTag` to reuse cached images. The response omits unchanged images and includes `assetsReused`.',
      },
    ],
  },
)
  .errors({
    BAD_REQUEST: { data: BadRequestDetailsSchema.optional() },
    ...causes('SLIDE_SOURCE_REFUSED'),
    NOT_FOUND: errorWithProblemTypeOnly(NotFoundResourceSchema),
    INTERNAL_SERVER_ERROR: {},
    GATEWAY_TIMEOUT: {},
  })
  .input(LocalCloudSlideSourceQuerySchema)
  .output(
    z.discriminatedUnion('status', [
      z.object({
        status: z.literal(200),
        headers,
        body: z.looseObject({}).meta({
          description:
            'Unmodified cloud response. See `SlideSourceSnapshotSchema` in `@inkeep/openknowledge-core/slides-preview`.',
        }),
      }),
      z.object({
        status: z
          .literal(304)
          .meta({ description: 'The cached deck and its images are current. No body.' }),
        headers,
      }),
    ]),
  );
