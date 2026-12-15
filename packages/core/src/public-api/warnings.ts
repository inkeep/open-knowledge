import * as z from 'zod';
import { responseEnum } from './response-enum.ts';
import { WARNING_CODES, WARNING_PAGES_URL } from './warning-codes.ts';

export { WARNING_CODES, type WarningCode } from './warning-codes.ts';

const CODE_DESCRIPTION = `See the [warning list](${WARNING_PAGES_URL}) for each code’s meaning. For unknown codes, display \`detail\`.`;

export const WARNING_DETAIL_RULE =
  'English message with details about this warning. You can display it directly. Use `code` in your application logic because the wording may change.';

export const WarningSchema = z
  .strictObject({
    code: responseEnum(WARNING_CODES, { description: CODE_DESCRIPTION }),
    detail: z.string().min(1).meta({ description: WARNING_DETAIL_RULE }),
  })
  .meta({
    id: 'Warning',
    description: 'The request succeeded with a warning. Check `code` for the cause.',
  });
export type Warning = z.input<typeof WarningSchema>;
export type ReceivedWarning = z.output<typeof WarningSchema>;

export const WarningsSchema = z.array(WarningSchema).min(1).meta({
  id: 'Warnings',
  description: 'Warnings in the order they occurred. Omitted if there are none.',
});
export type Warnings = [Warning, ...Warning[]];

export const warningsField = WarningsSchema.optional();

export function replyWarnings(entries: readonly Warning[]): { readonly warnings?: Warnings } {
  const [first, ...rest] = entries;
  return first === undefined ? {} : { warnings: [first, ...rest] };
}
