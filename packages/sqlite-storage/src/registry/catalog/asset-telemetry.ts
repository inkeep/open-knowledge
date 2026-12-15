import {
  type OperationAttributes,
  startOperation,
} from '@inkeep/openknowledge-server/operation-tracing';

type AssetMutation =
  | { readonly outcome: 'ok'; readonly affected: number; readonly rewrites?: number }
  | { readonly outcome: 'refused'; readonly refusal: NonNullable<OperationAttributes['refusal']> };

export function traceAssetMutation(
  origin: OperationAttributes['origin'],
  op: NonNullable<OperationAttributes['asset_op']>,
  mutation: AssetMutation,
): void {
  startOperation('catalog.asset', { origin, asset_op: op, ...mutation }).end();
}
