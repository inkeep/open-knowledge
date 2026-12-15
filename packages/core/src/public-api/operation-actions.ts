import type { BrainCapabilityAction, DocumentCapabilityAction } from './capabilities.ts';
import { OPERATION_ACTION_TABLE } from './operation-actions.generated.ts';
import type { WorkspaceCapabilityAction } from './workspace-capabilities.ts';

type DeclaredAction =
  | { readonly resource: 'brain'; readonly action: BrainCapabilityAction }
  | { readonly resource: 'workspace'; readonly action: WorkspaceCapabilityAction }
  | { readonly resource: 'document'; readonly action: DocumentCapabilityAction };

type OperationActionTable = typeof OPERATION_ACTION_TABLE;

export type ActionOperation = keyof OperationActionTable;

export type BrainActionOperation = {
  [Operation in ActionOperation]: OperationActionTable[Operation]['resource'] extends 'brain'
    ? Operation
    : never;
}[ActionOperation];

export type OperationAction<Operation extends ActionOperation> =
  OperationActionTable[Operation]['action'];

export const OPERATION_ACTIONS = OPERATION_ACTION_TABLE satisfies Readonly<
  Record<string, DeclaredAction>
>;

export function operationAction<Operation extends ActionOperation>(
  operation: Operation,
): OperationAction<Operation> {
  return OPERATION_ACTIONS[operation].action;
}
