import { publicApiContract } from './contract.ts';
import { listPublicApiProcedures } from './procedures.ts';

type EarlierAnswer = (answer: unknown) => unknown;

let byOperation: ReadonlyMap<string, EarlierAnswer> | undefined;

export function earlierAnswerOf(operationId: string): EarlierAnswer | undefined {
  byOperation ??= new Map(
    listPublicApiProcedures(publicApiContract).flatMap(({ route, meta }) =>
      meta.earlierAnswer === undefined ? [] : [[route.operationId, meta.earlierAnswer] as const],
    ),
  );
  return byOperation.get(operationId);
}
