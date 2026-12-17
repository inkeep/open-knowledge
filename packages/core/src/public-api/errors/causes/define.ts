import * as z from 'zod';
import type { ErrorName } from '../names.ts';

export type KebabOf<Code extends string> = Code extends `${infer Head}_${infer Tail}`
  ? `${Lowercase<Head>}-${KebabOf<Tail>}`
  : Lowercase<Code>;

type NamedCode<Code extends string> =
  KebabOf<Code> extends ErrorName
    ? Code
    : { readonly error: `Add "${KebabOf<Code>}" to ERROR_NAMES in errors/names.ts` };

const CapabilityReasonsSchema = z.array(z.string().min(1)).min(1).meta({
  description:
    'Everything the capability check found blocking this request, in priority order. The first entry is this error’s code in lowercase, such as `plan_limit` for `PLAN_LIMIT`. It matches the capability’s `reasons`. New values may appear.',
});

type CapabilityShape = { readonly reasons: z.ZodOptional<typeof CapabilityReasonsSchema> };

type OptionalWhenEmpty<Data extends z.ZodObject> =
  Record<never, never> extends z.input<Data> ? z.ZodOptional<Data> : Data;

type DataSchemaOf<
  Fields extends z.ZodRawShape | undefined,
  Capability extends boolean,
> = Fields extends z.ZodRawShape
  ? OptionalWhenEmpty<z.ZodObject<Capability extends true ? Fields & CapabilityShape : Fields>>
  : Capability extends true
    ? z.ZodOptional<z.ZodObject<CapabilityShape>>
    : undefined;

export type Retryability = boolean | 'varies';

export type LegacyReason =
  | string
  | null
  | ((data: Readonly<Record<string, unknown>>) => string | null);

interface CauseFacts<
  Status extends number,
  Retryable extends Retryability,
  Capability extends boolean,
  Fields extends z.ZodRawShape | undefined,
> {
  readonly status: Status;
  readonly retryable: Retryable;
  readonly retryInstruction?: string;
  readonly capability?: Capability;
  readonly summary: string;
  readonly data?: Fields;
  readonly legacyReason: LegacyReason;
}

export type CauseDataSchema = z.ZodObject | z.ZodOptional<z.ZodObject>;

export interface Cause<
  Code extends string = string,
  Status extends number = number,
  Retryable extends Retryability = Retryability,
  Data extends CauseDataSchema | undefined = CauseDataSchema | undefined,
> {
  readonly code: Code;
  readonly status: Status;
  readonly retryable: Retryable;
  readonly retryInstruction: string | undefined;
  readonly summary: string;
  readonly data: Data;
  readonly legacyReason: LegacyReason;
}

export function defineCause<
  const Code extends string,
  const Status extends number,
  const Retryable extends Retryability,
  const Fields extends z.ZodRawShape | undefined = undefined,
  const Capability extends boolean = false,
>(
  code: Code & NamedCode<Code>,
  facts: CauseFacts<Status, Retryable, Capability, Fields>,
): Cause<Code, Status, Retryable, DataSchemaOf<Fields, Capability>> {
  const shape = {
    ...facts.data,
    ...(facts.capability === true ? { reasons: CapabilityReasonsSchema.optional() } : {}),
  };
  const object = Object.keys(shape).length === 0 ? undefined : z.object(shape);
  const data = object?.safeParse({}).success === true ? object.optional() : object;
  return Object.freeze({
    code,
    status: facts.status,
    retryable: facts.retryable,
    retryInstruction: facts.retryInstruction,
    summary: facts.summary,
    data: data as DataSchemaOf<Fields, Capability>,
    legacyReason: facts.legacyReason,
  });
}
