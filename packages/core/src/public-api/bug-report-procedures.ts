import * as z from 'zod';
import { BUG_REPORT_WINDOW_SECONDS, BUG_REPORTS_PER_WINDOW } from '../public-api-values.ts';
import { BugReportIdSchema } from '../resource-ids.ts';
import { BRAIN_ID_ONLY_DESCRIPTION, BrainIdSchema } from './brain-reference.ts';
import { procedure } from './define.ts';

const BUG_REPORT_SUMMARY_MAX_LENGTH = 200;

const BUG_REPORT_DETAILS_MAX_LENGTH = 50_000;

const BUG_REPORT_ATTACHMENTS_MAX = 5;

const BUG_REPORT_ATTACHMENT_TEXT_MAX_LENGTH = 50_000;

export const BUG_REPORT_REFERENCE_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;

export const BUG_REPORT_APPROVALS = ['asked', 'standing'] as const;

export type BugReportApproval = (typeof BUG_REPORT_APPROVALS)[number];

const BugReportAttachmentSchema = z
  .strictObject({
    filename: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
      .meta({
        description:
          'Unique filename, such as `server.log`. Use 1 to 100 ASCII letters, digits, `.`, `_` or `-`. Start with a letter or digit.',
      }),
    text: z
      .string()
      .min(1)
      .max(BUG_REPORT_ATTACHMENT_TEXT_MAX_LENGTH)
      .meta({
        description: `File contents, up to ${BUG_REPORT_ATTACHMENT_TEXT_MAX_LENGTH} characters.`,
      }),
  })
  .meta({ id: 'BugReportAttachment', description: 'A text file sent with the report.' });

const BugReportInputSchema = z.strictObject({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(BUG_REPORT_SUMMARY_MAX_LENGTH)
    .regex(/^[^\r\n]*$/)
    .meta({
      description: `Describe the symptom in one line of up to ${BUG_REPORT_SUMMARY_MAX_LENGTH} characters. The ticket uses a shortened summary as its title and includes the full summary in its body.`,
    }),
  details: z
    .string()
    .trim()
    .min(1)
    .max(BUG_REPORT_DETAILS_MAX_LENGTH)
    .meta({
      description: `Describe what you tried, what happened and what you expected. Include relevant requests or tool calls, responses, errors, trace IDs, request IDs and document excerpts. Limit the description to ${BUG_REPORT_DETAILS_MAX_LENGTH} characters.`,
    }),
  brainId: BrainIdSchema.optional().meta({
    description: `${BRAIN_ID_ONLY_DESCRIPTION} If the issue affected a specific brain, include its ID to add its name and ID to the report.`,
  }),
  approval: z.enum(BUG_REPORT_APPROVALS).meta({
    description:
      'Use `asked` if the person reviewed and approved the summary, details and all attachments. Use `standing` if they previously authorized reports like this one without further review.',
  }),
  attachments: z
    .array(BugReportAttachmentSchema)
    .max(BUG_REPORT_ATTACHMENTS_MAX)
    .superRefine((attachments, context) => {
      const names = attachments.map(({ filename }) => filename);
      if (new Set(names).size !== names.length)
        context.addIssue({ code: 'custom', message: 'Each attachment needs its own filename.' });
    })
    .optional()
    .meta({
      description: `Up to ${BUG_REPORT_ATTACHMENTS_MAX} text files for logs or excerpts that exceed the \`details\` limit.`,
    }),
});

const BugReportReceiptSchema = z
  .object({
    reference: z.string().regex(BUG_REPORT_REFERENCE_PATTERN).meta({
      description: 'Ticket reference, such as `PRD-1234`.',
    }),
    reportId: BugReportIdSchema.meta({
      description: 'Report ID included in the ticket.',
    }),
  })
  .meta({ id: 'BugReportReceipt', description: 'Ticket reference and report ID.' });

export const createMyBugReport = procedure(
  {
    method: 'POST',
    path: '/v1/me/bug-reports',
    operationId: 'me_bugReports_create',
    successStatus: 201,
    summary: 'Report a bug',
    description: `Files a ticket with the OpenKnowledge team and returns its reference. The server removes recognized secrets and adds your email, app name, brain details and report ID.\n\nEach request creates a new ticket. Retry after \`503\` because the server filed no ticket. For \`504\` (\`WRITE_OUTCOME_UNKNOWN\`), tell the person the ticket may already exist. Do not resend.\n\nEach account can send ${BUG_REPORTS_PER_WINDOW} reports every ${BUG_REPORT_WINDOW_SECONDS / 60} minutes. Additional requests return \`429\` with \`Retry-After\`.`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Requires a signed-in account. If you supply a `brainId` you cannot access, the API returns `404` without sending the report.',
    },
    stability: 'beta',
    effect: 'create',
  },
)
  .errors({ NOT_FOUND: {}, TOO_MANY_REQUESTS: {} })
  .input(BugReportInputSchema)
  .output(BugReportReceiptSchema);
