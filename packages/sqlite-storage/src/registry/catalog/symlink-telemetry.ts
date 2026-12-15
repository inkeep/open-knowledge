import {
  type OperationAttributes,
  startOperation,
} from '@inkeep/openknowledge-server/operation-tracing';

type SymlinkMutation =
  | {
      readonly outcome: 'ok';
      readonly target_kind: NonNullable<OperationAttributes['target_kind']>;
      readonly dangling?: boolean;
      readonly hops?: number;
      readonly copies_forgotten?: number;
    }
  | { readonly outcome: 'refused'; readonly refusal: NonNullable<OperationAttributes['refusal']> };

export function traceSymlinkMutation(
  origin: OperationAttributes['origin'],
  op: NonNullable<OperationAttributes['symlink_op']>,
  mutation: SymlinkMutation,
): void {
  startOperation('catalog.symlink', { origin, symlink_op: op, ...mutation }).end();
}
