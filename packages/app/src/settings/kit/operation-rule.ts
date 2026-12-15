import { z } from 'zod';

interface ContractOperation<TInput> {
  readonly '~orpc': {
    readonly __TInputSchema?: { readonly type: TInput };
    readonly inputSchemas?: readonly unknown[];
  };
}

type TextLeaf =
  | z.ZodString
  | z.ZodOptional<z.ZodString>
  | z.ZodOptional<z.ZodNullable<z.ZodString>>;

type TextFieldOf<TShape> = {
  [K in keyof TShape & string]: TShape[K] extends TextLeaf ? K : never;
}[keyof TShape & string];

type TextField<TSchema> = TSchema extends z.ZodObject<infer TShape> ? TextFieldOf<TShape> : never;

export function operationTextRule<TInput>(
  operation: ContractOperation<TInput>,
  field: TextField<TInput>,
): z.ZodString {
  const [input] = operation['~orpc'].inputSchemas ?? [];
  const leaf = input instanceof z.ZodObject ? input.shape[field] : undefined;
  const present = leaf instanceof z.ZodOptional ? leaf.unwrap() : leaf;
  const rule = present instanceof z.ZodNullable ? present.unwrap() : present;
  if (rule instanceof z.ZodString) return rule;
  throw new Error(`${field} is not a text field of this operation's input.`);
}

export type SettingsRuleOutcome =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly issue: z.core.$ZodIssue };

export function checkSettingsRule(
  rule: z.ZodType<string, string>,
  value: string,
): SettingsRuleOutcome {
  const parsed = rule.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const [issue] = parsed.error.issues;
  if (issue === undefined) throw new Error('A failed settings rule check reported no issue.');
  return { ok: false, issue };
}

export function settingsRuleRequired(rule: z.ZodType<string, string>): boolean {
  return !rule.safeParse('').success;
}
