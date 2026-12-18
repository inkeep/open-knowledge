import * as z from 'zod';

function knownValues(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .map(([value, meaning]) => `\`${value}\`: ${meaning}`)
    .join(' ');
}

export interface CapabilityObjectOptions<Action extends string = string> {
  readonly id: string;
  readonly subject: string;
  readonly actions: Readonly<Record<Action, string>>;
  readonly reasonsFor: (action: Action) => readonly string[];
  readonly reasons: Readonly<Record<string, string>>;
  readonly firstReasonOnly?: boolean;
}

function codeList(values: readonly string[]): string {
  return [...new Set(values)].map((value) => `\`${value}\``).join(', ');
}

function actionDescription<Action extends string>(
  options: CapabilityObjectOptions<Action>,
  action: Action,
): string {
  const text = options.actions[action];
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  const reasons = options.reasonsFor(action);
  return options.firstReasonOnly === true || reasons.length === 0
    ? sentence
    : `${sentence} Reasons: ${codeList(reasons)}.`;
}

const ALLOWED_DESCRIPTION =
  '`false` exactly when `reasons` is not empty. The action is checked again when you take it.';
const REASONS_DESCRIPTION =
  'Why you cannot take the action now, the one about your access first. Empty when `allowed` is `true`.';

const entryFields = {
  allowed: z.boolean().meta({ description: ALLOWED_DESCRIPTION }),
  reasons: z.array(z.string().min(1)).meta({ description: REASONS_DESCRIPTION }),
};

function consistent(entry: { readonly allowed: boolean; readonly reasons: readonly string[] }) {
  return entry.allowed === (entry.reasons.length === 0);
}

const CONSISTENT = { error: 'A capability is allowed exactly when it has no reasons' };

export const CapabilityDecisionSchema = z.object(entryFields).refine(consistent, CONSISTENT).meta({
  id: 'CapabilityDecision',
  description: 'Whether you can take an action, and why not.',
});

function firstReasonEntry<Action extends string>(
  options: CapabilityObjectOptions<Action>,
  action: Action,
) {
  const reasons = options.reasonsFor(action);
  return z
    .object({
      ...entryFields,
      reasons: z.array(z.string().min(1)).meta({
        description: `Only the first reason that applies, in this order: ${knownValues(
          Object.fromEntries(reasons.map((reason) => [reason, options.reasons[reason]])),
        )} Empty when \`allowed\` is \`true\`.`,
      }),
    })
    .refine(consistent, CONSISTENT)
    .describe(actionDescription(options, action));
}

function capabilityEntry<Action extends string>(
  options: CapabilityObjectOptions<Action>,
  action: Action,
) {
  return options.firstReasonOnly === true
    ? firstReasonEntry(options, action)
    : CapabilityDecisionSchema.meta({ description: actionDescription(options, action) });
}

export function capabilityObjectShape<const Action extends string>(
  options: CapabilityObjectOptions<Action>,
) {
  return Object.fromEntries(
    (Object.keys(options.actions) as Action[]).map((action) => [
      action,
      capabilityEntry(options, action),
    ]),
  ) as { [A in Action]: ReturnType<typeof capabilityEntry<Action>> };
}

export function capabilityObjectMeta<Action extends string>(
  options: CapabilityObjectOptions<Action>,
) {
  const reasons = knownValues(options.reasons);
  const description = `What you can do ${options.subject}; ignore unknown actions.`;
  return {
    id: `${options.id}Capabilities`,
    description: reasons ? `${description} Reasons: ${reasons}` : description,
  };
}

const NOT_REPORTED = 'not_reported';

const NOT_REPORTED_DECISION = { allowed: false, reasons: [NOT_REPORTED] } as const;

const unreportedDecisions = new WeakMap<object, Readonly<Record<string, unknown>>>();

export function unreportedCapabilityDecisions(
  schema: z.ZodType,
): Readonly<Record<string, unknown>> | undefined {
  return unreportedDecisions.get(schema._zod.def);
}

function readingUnreported<const S extends z.ZodType>(
  schema: S,
  decisions: Readonly<Record<string, unknown>>,
): S {
  unreportedDecisions.set(schema._zod.def, decisions);
  return schema;
}

function refusedEach<Action extends string>(
  actions: Readonly<Record<Action, string>>,
): Record<string, unknown> {
  return Object.fromEntries(Object.keys(actions).map((action) => [action, NOT_REPORTED_DECISION]));
}

export function capabilityObjectSchema<const Action extends string>(
  options: CapabilityObjectOptions<Action>,
) {
  return readingUnreported(
    z.looseObject(capabilityObjectShape(options)).meta(capabilityObjectMeta(options)),
    refusedEach(options.actions),
  );
}

export function capabilityObjectSchemaWith<
  const Action extends string,
  const Extended extends Action,
  const Extra extends z.ZodRawShape,
>(
  options: CapabilityObjectOptions<Action> & {
    readonly extended: Extended;
    readonly fields: Extra;
    readonly refused: z.output<z.ZodObject<Extra>>;
    readonly agrees: {
      readonly check: (
        entry: { readonly allowed: boolean } & z.output<z.ZodObject<Extra>>,
      ) => boolean;
      readonly message: string;
    };
  },
) {
  const entry = z
    .object({
      ...entryFields,
      ...options.fields,
    })
    .refine(
      (entry) => consistent(entry as { readonly allowed: boolean; readonly reasons: string[] }),
      CONSISTENT,
    )
    .refine(
      (entry) =>
        options.agrees.check(entry as { readonly allowed: boolean } & z.output<z.ZodObject<Extra>>),
      { error: options.agrees.message },
    )
    .describe(actionDescription(options, options.extended));
  return readingUnreported(
    z
      .looseObject({
        ...capabilityObjectShape(options),
        ...({ [options.extended]: entry } as { [A in Extended]: typeof entry }),
      })
      .meta(capabilityObjectMeta(options)),
    {
      ...refusedEach(options.actions),
      [options.extended]: { ...NOT_REPORTED_DECISION, ...options.refused },
    },
  );
}
