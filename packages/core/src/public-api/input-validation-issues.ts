import * as z from 'zod';

export const InputValidationIssuesSchema = z
  .object({
    issues: z
      .array(
        z
          .object({
            path: z.array(z.union([z.string(), z.number()])).meta({
              description: 'Path to the invalid value in the request.',
            }),
            message: z.string().meta({ description: 'What is wrong with the value.' }),
          })
          .loose()
          .meta({
            id: 'InputValidationIssue',
            description: 'A request value that failed validation.',
          }),
      )
      .meta({
        description: 'One entry per invalid input.',
      }),
    contentControlAdmission: z.literal(true).optional().meta({
      description:
        'Present only when input validation refused text because it holds a C0 control character other than TAB, LF or CR. Classify that refusal by this member, never by `message` text.',
    }),
  })
  .meta({
    id: 'InputValidationIssues',
    description: 'The request failed validation. No changes were applied.',
  });

export const BadRequestDetailsSchema = z
  .object({
    issues: InputValidationIssuesSchema.shape.issues.optional(),
    field: z.string().optional().meta({
      description: 'Header or field that failed validation.',
    }),
    detail: z.string().optional().meta({
      description: 'How to correct the request.',
    }),
    contentControlAdmission: InputValidationIssuesSchema.shape.contentControlAdmission,
  })
  .loose()
  .meta({
    id: 'InvalidRequestDetails',
    description:
      'For validation errors, each entry in `issues` includes a `path` and `message`. Other `400` responses may include `type`, `field` or `detail`.',
  });

export function isContentControlAdmissionIssue(issue: unknown): boolean {
  if (typeof issue !== 'object' || issue === null) return false;
  const params: unknown = Reflect.get(issue, 'params');
  return (
    typeof params === 'object' &&
    params !== null &&
    Reflect.get(params, 'contentControlAdmission') === true
  );
}
