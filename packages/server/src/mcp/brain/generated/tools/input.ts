import { z } from 'zod';

const IDEMPOTENCY_KEY = 'idempotencyKey';

export type KeyedOperation = 'create' | 'edit' | 'undo';

export const UNDO_RETRY_ADVICE =
  'Undo keys last at most 10 minutes. The server can forget them sooner under load or when a local server stops. Check the document before retrying. Once the key is forgotten, a retry can undo more edits.';

const STORED_KEY =
  'Reuse the key with the same request after a lost response to avoid creating a duplicate. A retry returns the current brain or comment thread. To start over after brain setup fails, use a new key. One is generated when omitted.';

export const EDIT_RETRY_ADVICE =
  'Cloud keeps edit keys for 10 minutes from the first attempt, even if the brain unloads. A local server forgets them when it stops or after 10 minutes. If storage-error reports data.committed as true, the edit applied. Even if the edit is no longer visible, do not send it again. On write_outcome_unknown or an unconfirmed storage-error, read the document before using a new key.';

const EDIT_KEY = `If omitted, the tool generates a key. To recover a lost response, retry with the same key and arguments in the same session. ${EDIT_RETRY_ADVICE} Send the etag from your read as ifMatch. After the key expires, ifMatch rejects a change to different text with 412, but the edit can apply again if the text returns to that etag. On 412 or an uncertain result, read the document again. Only if the change is missing, use a new key and the etag you read as ifMatch.`;

const KEY_HELP = {
  create: STORED_KEY,
  publish:
    'A UUID for one publish by you in this brain. A key is generated if omitted. Repeat the same request with the original key to recover an accepted snapshot. Changing the document under that key returns 409 (idempotency-key-reused). Use a new key to republish.',
  edit: EDIT_KEY,
  undo: `Reuse the same key and arguments for a retry. ${UNDO_RETRY_ADVICE} One is generated when omitted.`,
} satisfies Record<KeyedOperation | 'publish', string>;

const DETAILED_PARTS = ['params', 'query', 'body'] as const;

function partShape(field: unknown): z.ZodRawShape | undefined {
  const inner = field instanceof z.ZodOptional ? field.unwrap() : field;
  return inner instanceof z.ZodObject ? inner.shape : undefined;
}

export function operationShape(
  schema: z.ZodType | undefined,
  fixed: Readonly<Record<string, unknown>>,
): z.ZodRawShape {
  if (schema === undefined) return {};
  if (schema instanceof z.ZodObject) return schema.shape;
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const matches = schema.options.filter(
      (option): option is z.ZodObject =>
        option instanceof z.ZodObject &&
        Object.entries(fixed).every(
          ([key, value]) => option.shape[key]?.safeParse(value).success === true,
        ),
    );
    if (matches.length === 1 && matches[0] !== undefined) return matches[0].shape;
  }
  throw new Error('MCP input requires an object or a union selected by fixed fields.');
}

export function detailedParts(shape: z.ZodRawShape): [string, z.ZodRawShape][] {
  return DETAILED_PARTS.flatMap((part) => {
    const fields = partShape(shape[part]);
    return fields ? [[part, fields]] : [];
  });
}

export function detailedApiInput(
  parts: readonly [string, z.ZodRawShape][],
  input: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    parts.map(([part, fields]) => [
      part,
      Object.fromEntries(
        Object.keys(fields).flatMap((key) => (key in input ? [[key, input[key]]] : [])),
      ),
    ]),
  );
}

export function keyedOperation(
  operationId: string,
  shape: z.ZodRawShape,
  omit: readonly string[],
): KeyedOperation | undefined {
  if (!(IDEMPOTENCY_KEY in shape) || omit.includes(IDEMPOTENCY_KEY)) return undefined;
  if (operationId === 'brains_documents_undo') return 'undo';
  return 'ifMatch' in shape && !omit.includes('ifMatch') ? 'edit' : 'create';
}

export function opFields(
  shape: z.ZodRawShape,
  omit: readonly string[],
  keyHelp: keyof typeof KEY_HELP | undefined,
): z.ZodRawShape {
  if ('kind' in shape && !omit.includes('kind'))
    throw new Error('An operation input field named kind would replace op.kind; omit or fix it.');
  return Object.fromEntries(
    Object.entries(shape).flatMap(([key, field]): [string, z.ZodType][] =>
      omit.includes(key) || key === 'brainId'
        ? []
        : [
            [
              key,
              key === IDEMPOTENCY_KEY && keyHelp !== undefined
                ? z.optional(field).meta({ description: KEY_HELP[keyHelp] })
                : (field as z.ZodType),
            ],
          ],
    ),
  );
}
