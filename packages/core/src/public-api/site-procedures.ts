import * as z from 'zod';
import {
  PUBLISH_CARD_BASE64_MAX_CHARS,
  PUBLISH_DIAGRAM_MAX_CHARS,
  PUBLISH_DIAGRAMS_MAX,
  SITE_PAGE_STATUSES,
  SITE_SNAPSHOT_STATUSES,
} from '../public-api-values.ts';
import { IdempotencyKeySchema, ResourceIdSchemas } from '../resource-ids.ts';
import { BrainPathIdSchema } from './contract-shared.ts';
import { procedure } from './define.ts';
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { InputValidationIssuesSchema } from './input-validation-issues.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { newestFirst } from './list-order.ts';
import { brainMembership, brainRelationAction } from './permission.ts';
import { idFormsDescription } from './resource-id-descriptions.ts';
import { responseEnum } from './response-enum.ts';
import {
  BrainIdSchema,
  CursorSchema,
  LimitSchema,
  NextCursorSchema,
  PAGE_PAGINATION,
  UserSchema,
} from './schemas.ts';
import { hostnameSchema } from './string-formats.ts';
import { timestampSchema } from './timestamps.ts';
import { warningsField } from './warnings.ts';

const SHA256 = /^[0-9a-f]{64}$/;

const SiteIdSchema = ResourceIdSchemas.site.meta({ description: 'Site ID.' });

const SitePageIdSchema = ResourceIdSchemas.publishedPage.meta({
  description: `Page ID. ${idFormsDescription('publishedPage')}`,
});

const SiteSnapshotIdSchema = ResourceIdSchemas.siteSnapshot.meta({
  description: `ID of a single page build. ${idFormsDescription('siteSnapshot')}`,
});

const SiteDocumentIdSchema = ResourceIdSchemas.document.meta({
  description: `ID of the published document. Renaming the document preserves its ID. ${idFormsDescription('document')}`,
});

const SitePageSchema = z
  .object({
    id: SitePageIdSchema,
    documentId: SiteDocumentIdSchema,
    documentPath: z.string().nullable().meta({
      description:
        'Document path in the brain when the page last went live, including the extension (for example, `guides/setup.md`). `null` until the first successful publish.',
    }),
    url: z.url().meta({ description: 'The public address of the page.' }),
    title: z.string().meta({ description: 'Page title at the last publish.' }),
    status: responseEnum(SITE_PAGE_STATUSES, { description: 'The page state on the site.' }),
    liveSnapshotId: SiteSnapshotIdSchema.nullable().meta({
      description:
        'ID of the last snapshot confirmed live, or `null` if none. Reading the page can confirm a completed build.',
    }),
    liveSourceHash: z.string().nullable().meta({
      description:
        'SHA-256 hash of the published source in lowercase hexadecimal. A different hash for the current source indicates unpublished changes. `null` if no snapshot is live or the live snapshot lacks a hash.',
    }),
    lastSnapshotId: SiteSnapshotIdSchema.nullable().meta({
      description: 'Most recent snapshot, including builds that never went live.',
    }),
    publishedAt: z.iso.datetime().nullable().meta({
      description: 'Last publication time in ISO 8601 UTC, or `null` if never published.',
    }),
    publishedBy: UserSchema.nullable().meta({
      description: 'Who published the live version, or `null` if no version is live.',
    }),
    unpublishedAt: z.iso.datetime().nullable().meta({
      description:
        'When the page was last unpublished, in ISO 8601 UTC. `null` if never unpublished.',
    }),
    createdAt: timestampSchema(
      'When the first publish request created the page, even if that build failed.',
    ),
  })
  .meta({ id: 'SitePage', description: 'A site page and its publication status.' });

const SiteSchema = z
  .object({
    id: SiteIdSchema,
    brainId: BrainIdSchema,
    canonicalHost: hostnameSchema('The site’s canonical hostname.', [
      'handbook-calm-river.openknowledge.page',
    ]),
    url: z.url().meta({ description: 'The public address of the site.' }),
    status: responseEnum(['active', 'taken_down'], { description: 'The site state.' }),
    createdAt: timestampSchema('When the first publish request created the site.'),
  })
  .meta({ id: 'Site', description: 'A brain’s public site.' });

const SitePagePageSchema = z
  .object({
    items: z.array(SitePageSchema).meta({
      description: 'Site pages and their `status`. Includes unpublished pages.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({ id: 'SitePagePage', description: 'Paginated list of site pages.' });

const PublishDiagramSchema = z
  .strictObject({
    sourceHash: z.string().regex(SHA256).meta({
      description:
        'SHA-256 hash of the Mermaid source in lowercase hexadecimal. Before hashing, convert CRLF and CR to LF and trim surrounding whitespace.',
    }),
    light: z.string().max(PUBLISH_DIAGRAM_MAX_CHARS).meta({ description: 'SVG for light mode.' }),
    dark: z.string().max(PUBLISH_DIAGRAM_MAX_CHARS).meta({ description: 'SVG for dark mode.' }),
  })
  .meta({ description: 'A rendered Mermaid diagram.' });

const PublishPageInputShape = {
  card: z.base64().max(PUBLISH_CARD_BASE64_MAX_CHARS).optional().meta({
    description:
      'Base64-encoded PNG for link previews (1200 × 630 pixels, up to 1 MiB). Omit it to generate a card from the page title and description.',
  }),
  diagrams: z.array(PublishDiagramSchema).max(PUBLISH_DIAGRAMS_MAX).default([]).meta({
    description:
      'Rendered Mermaid diagrams. The site displays the source code for any diagram without an SVG.',
  }),
};

const SiteSnapshotSchema = z
  .object({
    id: SiteSnapshotIdSchema,
    siteId: SiteIdSchema,
    pageId: SitePageIdSchema,
    status: responseEnum(SITE_SNAPSHOT_STATUSES, {
      description:
        'The build status: `queued` and `building` are in progress; `ready` serves the page at its URL; `retained` was replaced or unpublished; `failed` ended unconfirmed, though with `errorCode` `expiry_unreconciled` the site may still serve it; `cancelled` was unpublished before serving.',
    }),
    url: z
      .url()
      .nullable()
      .meta({ description: 'Public page URL, or `null` unless `status` is `ready`.' }),
    errorCode: z.string().nullable().meta({
      description:
        'Failure code in snake_case, or `null` unless `status` is `failed`. Examples include `document_missing`, `document_closed`, `page_refused`, `batch_limit`, `publish_unavailable`, `snapshot_stale`, `render_failed`, `asset_copy_failed`, `manifest_mismatch`, `activation_expired`, `job_unreadable` and `expiry_unreconciled`.',
    }),
    warnings: warningsField,
    startedAt: timestampSchema('When the build started.'),
    endedAt: z.iso.datetime().nullable().meta({
      description: 'Build completion time in ISO 8601 UTC, or `null` while the build runs.',
    }),
  })
  .meta({ id: 'SiteSnapshot', description: 'A page build and its current status.' });

const readPermission = {
  requires: brainMembership,
  text: 'Requires `can_discover` on the workspace and access to the brain. A missing site or brain returns `404`.',
} as const;

const pageListPermission = {
  requires: brainMembership,
  text: 'Requires `can_discover` on the workspace and access to the brain. A missing brain returns `404`.',
} as const;

const pageReadPermission = {
  requires: brainMembership,
  text: 'Requires `can_discover` on the workspace and access to the brain. A missing brain or page returns `404`.',
} as const;

const publishPermission = {
  requires: brainRelationAction('can_delete'),
  text: 'Requires `can_delete` on the brain (Owners only) and `can_discover` on its workspace. The API returns `404` if you lack `can_view` or the site or page is missing.',
} as const;

const sitePublishErrors = {
  ...BRAIN_ACCESS_CAUSES,
  BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
  NOT_FOUND: {},
  ...causes('CARD_REFUSED', 'CONCURRENT_OPERATION', 'IDEMPOTENCY_KEY_REUSED'),
};

export const getBrainSite = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/site',
    operationId: 'brains_site_get',
    summary: 'Get a brain’s site',
    description:
      'Returns the site’s address and status. Use `brains_site_pages_list` to list its pages. A site can exist before its first page goes live. Returns `404` if the brain has no site.\n\nThis request can complete a pending publish or takedown. For a build to go live, both you and the person who started it need `can_delete` on the brain.',
  },
  { credentials: 'api-client', permission: readPermission, stability: 'beta', effect: 'read' },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainPathIdSchema }))
  .output(SiteSchema);

const SITE_READ_SETTLES =
  'Like `brains_site_get`, this request can complete a pending publish or takedown.';

export const listSitePages = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/site/pages',
    operationId: 'brains_site_pages_list',
    summary: 'List site pages',
    description: `Lists site pages, including unpublished ones. Pass \`documentId\` to find a single document’s page. Returns an empty list if the brain has no site or no page matches. \`status\` shows the last confirmed state. The server does not check the public site. Pages can change between requests. Start again without a cursor to refresh earlier results. ${SITE_READ_SETTLES}`,
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: pageListPermission,
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      documentId: SiteDocumentIdSchema.optional(),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(SitePagePageSchema);

export const getSitePage = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/site/pages/{pageId}',
    operationId: 'brains_site_pages_get',
    summary: 'Get a site page',
    description: `Returns a page and its last confirmed \`status\`, as in \`brains_site_pages_list\`. The server does not check the public site. ${SITE_READ_SETTLES}`,
  },
  { credentials: 'api-client', permission: pageReadPermission, stability: 'beta', effect: 'read' },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainPathIdSchema, pageId: SitePageIdSchema }))
  .output(SitePageSchema);

export const publishBrainPage = procedure(
  {
    method: 'POST',
    path: '/v1/brains/{brainId}/site/pages/publish',
    operationId: 'brains_site_pages_publish',
    summary: 'Publish a page',
    description:
      'Queues a public static page and returns `201` with its snapshot; the first creates the site; republishing keeps the URL. One build runs per brain at a time.\n\nPoll `brains_site_snapshots_get` every 1 to 2 seconds until `status` is `ready` (live), `failed`, `retained` or `cancelled`; the publisher must still have `can_delete` then. After a server error or lost response, retry with the same `idempotencyKey` and body, waiting on `409` (`CONCURRENT_OPERATION`). Without a key, filter `brains_site_pages_list` by `documentId` and check `lastSnapshotId` first.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: publishPermission,
    stability: 'beta',
    effect: 'action',
    idempotent: false,
    mcp: { omit: ['card', 'diagrams'] },
  },
)
  .errors(sitePublishErrors)
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      documentId: SiteDocumentIdSchema,
      ...PublishPageInputShape,
      idempotencyKey: IdempotencyKeySchema.optional().meta({
        description:
          'A UUID for one publish by you in this brain. Reusing the key with a different document, card or diagrams returns `IDEMPOTENCY_KEY_REUSED` while the request is pending or after it was accepted. Use a new key to republish.',
      }),
    }),
  )
  .output(SiteSnapshotSchema);

export const getSiteSnapshot = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/site/snapshots/{snapshotId}',
    operationId: 'brains_site_snapshots_get',
    summary: 'Get a site build’s status',
    description:
      'Poll every 1 to 2 seconds, with a time limit, while `status` is `queued` or `building`. If the limit passes and you lack `can_delete`, ask a brain Owner to check the build.\n\nThis request can make a build live within 10 minutes of completion if both you and the publisher still have `can_delete` on the brain.\n\nIf `status` is `failed`, check `errorCode`: `activation_expired` means the build missed that deadline, and `job_unreadable` that its status could not be read.',
  },
  { credentials: 'api-client', permission: readPermission, stability: 'beta', effect: 'read' },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainPathIdSchema, snapshotId: SiteSnapshotIdSchema }))
  .output(SiteSnapshotSchema);

export const unpublishSitePage = procedure(
  {
    method: 'POST',
    path: '/v1/brains/{brainId}/site/pages/{pageId}/unpublish',
    operationId: 'brains_site_pages_unpublish',
    summary: 'Unpublish a page',
    description:
      'Returns the page as last confirmed by the server after processing the unpublish request. Removal can take a few minutes. A later publish reuses the same ID and URL. If a publish overlaps this request, `liveSnapshotId` identifies the version still live at confirmation, or is `null` if none is live.\n\nAfter `504` `WRITE_OUTCOME_UNKNOWN`, a `503` or a lost reply, read the page before retrying. A retry can take down a newer version or cancel a new build.',
  },
  {
    credentials: 'api-client',
    permission: publishPermission,
    stability: 'beta',
    effect: 'action',
    idempotent: false,
    mcp: {
      summary:
        'Unpublish a page. After write-outcome-unknown, a 503 or a lost reply, call get_page before retrying. A retry can take down a newer version or cancel a new build.',
    },
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    SERVICE_UNAVAILABLE: {},
    ...causes('CONCURRENT_OPERATION', 'WRITE_OUTCOME_UNKNOWN'),
  })
  .input(z.strictObject({ brainId: BrainPathIdSchema, pageId: SitePageIdSchema }))
  .output(SitePageSchema);
