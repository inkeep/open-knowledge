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
        description: 'Unique attachment filename, such as `server.log`.',
      }),
    text: z.string().min(1).max(BUG_REPORT_ATTACHMENT_TEXT_MAX_LENGTH).meta({
      description: 'Plain-text file contents.',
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
      description:
        'One-line symptom summary. Used as the ticket title (shortened if needed) and included in the body.',
    }),
  details: z.string().trim().min(1).max(BUG_REPORT_DETAILS_MAX_LENGTH).meta({
    description:
      'What you tried, what happened, and what you expected. Include relevant requests, errors, request IDs, and excerpts.',
  }),
  brainId: BrainIdSchema.optional().meta({
    description: `${BRAIN_ID_ONLY_DESCRIPTION} Include if the issue affected a specific brain to attach its name and ID.`,
  }),
  approval: z.enum(BUG_REPORT_APPROVALS).meta({
    description:
      'Use `asked` if the user reviewed and approved the summary, details and all attachments. Use `standing` for prior authorization covering this report.',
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
      description: 'Optional text files for logs or excerpts that do not fit in `details`.',
    }),
});

const BugReportReceiptSchema = z
  .object({
    reference: z.string().regex(BUG_REPORT_REFERENCE_PATTERN).meta({
      description: 'Ticket reference, such as `PRD-1234`.',
    }),
    reportId: BugReportIdSchema.meta({
      description: 'Unique ID for this report, included in the filed ticket.',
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
    description: `Files a new ticket each time and returns its reference. Removes recognized secrets and includes your email, app name, brain details and report ID. A \`503\` means no ticket was filed. After \`WRITE_OUTCOME_UNKNOWN\`, the ticket may exist, so do not resend. Limited to ${BUG_REPORTS_PER_WINDOW} per ${BUG_REPORT_WINDOW_SECONDS / 60} minutes per account.`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Requires a signed-in account. If you supply a `brainId` you cannot access, the API returns `404` without sending the report.',
    },
    stability: 'stable',
    effect: 'create',
  },
)
  .errors({ NOT_FOUND: {}, TOO_MANY_REQUESTS: {} })
  .input(BugReportInputSchema)
  .output(BugReportReceiptSchema);
