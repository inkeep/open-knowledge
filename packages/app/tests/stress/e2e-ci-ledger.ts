// WARN: Node also loads this module with type stripping alone, outside Vite and the TypeScript compiler, so it imports nothing and uses only erasable syntax.

interface E2eCiLedgerFields {
  file: string;
  reason: string;
  evidence: string;
}

export type E2eCiLedgerEntry =
  | (E2eCiLedgerFields & {
      issue: string;
      owner: string;
      until: string;
      exit: string;
      permanent?: never;
    })
  | (E2eCiLedgerFields & {
      permanent: true;
      issue?: never;
      owner?: never;
      until?: never;
      exit?: never;
    });

export const E2E_CI_EXCLUSIONS: readonly E2eCiLedgerEntry[] = [
];
