import * as z from 'zod';
import { controlCodePointHex, isDisallowedContentControl } from '../../util/content-controls.ts';
import { isProjectSkillBundlePath, validateDocName } from '../../util/doc-name.ts';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function checkWellFormedText(
  value: string,
  context: z.RefinementCtx,
  path: string[] = [],
): void {
  if (value.isWellFormed()) return;
  const offset = value.search(LONE_SURROGATE);
  context.addIssue({
    code: 'custom',
    path,
    message: `Lone UTF-16 surrogate U+${controlCodePointHex(value.charCodeAt(offset))}; zero-based UTF-16 offset ${offset}. Send whole characters: an emoji or other character outside the Basic Multilingual Plane is a high and a low surrogate together.`,
  });
}

export function checkAgentContent(
  value: string,
  context: z.RefinementCtx,
  path: string[] = [],
): void {
  checkWellFormedText(value, context, path);
  for (let offset = 0; offset < value.length; offset++) {
    const codePoint = value.charCodeAt(offset);
    if (isDisallowedContentControl(codePoint)) {
      context.addIssue({
        code: 'custom',
        path,
        params: { contentControlAdmission: true, contentControlCodePoint: codePoint },
        message: `C0 U+${controlCodePointHex(codePoint)}; zero-based UTF-16 offset ${offset}. TAB/LF/CR allowed. New text/requested repair: remove/replace with printable escapes. Ask the content owner before removing retained controls.`,
      });
      return;
    }
  }
}

export const agentContentField = z.string().superRefine(checkAgentContent);

function checkDocName(value: string, ctx: z.RefinementCtx): void {
  const result = validateDocName(isProjectSkillBundlePath(value) ? value.slice(1) : value);
  if (!result.ok) {
    ctx.addIssue({ code: 'custom', message: result.reason });
  }
}

export const safeDocNameField = z.string().superRefine(checkDocName).optional();

export const agentIdentityFields = {
  agentId: z.string().optional(),
  agentName: z.string().optional(),
  colorSeed: z.string().optional(),
  clientName: z.string().optional(),
  clientVersion: z.string().optional(),
  label: z.string().optional(),
};

export const summaryField = z.string().optional();

export const URN_UUID_RE =
  // oxlint-disable-next-line ok/no-raw-uuid-validator -- a problem instance is urn:uuid: plus a request ID, which stays a UUID
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
