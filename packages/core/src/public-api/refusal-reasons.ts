import * as z from 'zod';
import {
  KNOWN_REFUSAL_REASONS,
  type KnownRefusalReason,
  type RefusalFactsOf,
  refusalFacts,
} from './reasons.ts';
import { REFUSAL_CAUSES, type RefusalCauses } from './refusal-causes.ts';

export { KNOWN_REFUSAL_REASONS, type KnownRefusalReason };

function nonEmpty<T>(items: readonly T[], owner: string): readonly [T, ...T[]] {
  const [first, ...rest] = items;
  if (first === undefined) throw new Error(`${owner} needs at least one refusal reason`);
  return [first, ...rest];
}

type DecodedRefusal<Reason extends KnownRefusalReason> = Omit<
  z.output<RefusalCauses[Reason]>,
  'retryable' | 'reasons' | 'type'
>;

export type KnownRefusal = {
  [Reason in KnownRefusalReason]: DecodedRefusal<Reason>;
}[KnownRefusalReason];

const CAUSES_BY_REASON: Readonly<Record<KnownRefusalReason, z.ZodObject>> = REFUSAL_CAUSES;

function decodedCause(reason: KnownRefusalReason): z.ZodObject {
  const { shape } = CAUSES_BY_REASON[reason];
  return z.object(
    Object.fromEntries(['reason', ...refusalFacts(reason).details].map((key) => [key, shape[key]])),
  );
}

const KnownRefusalSchema = z.discriminatedUnion(
  'reason',
  nonEmpty(KNOWN_REFUSAL_REASONS.map(decodedCause), 'The known refusal decoder'),
);

export interface GenericRefusal {
  readonly reason: null;
}

export const GENERIC_REFUSAL: GenericRefusal = Object.freeze({ reason: null });

export function decodeRefusal(data: unknown): KnownRefusal | GenericRefusal {
  const decoded = KnownRefusalSchema.safeParse(data);
  return decoded.success ? (decoded.data as KnownRefusal) : GENERIC_REFUSAL;
}

type RetryableFor<Reason extends KnownRefusalReason> = RefusalFactsOf<Reason>['retryable'];

export type KnownRefusalData<Reason extends KnownRefusalReason> = Reason extends KnownRefusalReason
  ? Extract<KnownRefusal, { readonly reason: Reason }> & {
      readonly retryable: RetryableFor<Reason>;
    }
  : never;

export function refusalData<const Refusal extends KnownRefusal>(
  refusal: Refusal,
): Refusal & { readonly retryable: RetryableFor<Refusal['reason']> } {
  return {
    ...refusal,
    retryable: refusalFacts(refusal.reason).retryable as RetryableFor<Refusal['reason']>,
  };
}

function meaningsOf(reasons: readonly (readonly [string, string])[]): string {
  return reasons.map(([reason, meaning]) => `\`${reason}\`: ${meaning}`).join(' ');
}

export function refusalDataSchema<const Reason extends KnownRefusalReason>(options: {
  readonly id: string;
  readonly description: string;
  readonly reasons: { readonly [Known in Reason]: string };
  readonly reasonsList?: string;
}) {
  const reasons = Object.entries(options.reasons) as [Reason, string][];
  return z
    .discriminatedUnion(
      'reason',
      nonEmpty(
        reasons.map(([reason]): RefusalCauses[Reason] => REFUSAL_CAUSES[reason]),
        options.id,
      ),
    )
    .meta({
      id: options.id,
      description: [
        options.description,
        meaningsOf(reasons),
        ...(options.reasonsList === undefined ? [] : [`\`reasons\`: ${options.reasonsList}`]),
      ].join(' '),
    });
}
