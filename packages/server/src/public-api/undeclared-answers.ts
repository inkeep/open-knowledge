import * as asyncHooks from 'node:async_hooks';
import { getLogger } from '../runtime-logger.ts';

export interface UndeclaredAnswer {
  readonly operationId: string | undefined;
  readonly sent: string;
  readonly answered: string | undefined;
}

type UndeclaredAnswerListener = (swap: UndeclaredAnswer) => void;

let answering: InstanceType<typeof asyncHooks.AsyncLocalStorage<string>> | undefined;

function answeringStore() {
  answering ??= new asyncHooks.AsyncLocalStorage<string>();
  return answering;
}
const listeners = new Set<UndeclaredAnswerListener>();
const log = getLogger('public-api.undeclared-answers');

export function answeringOperation<T>(operationId: string | undefined, run: () => T): T {
  return operationId === undefined ? run() : answeringStore().run(operationId, run);
}

export function recordUndeclaredAnswer(sent: string, answered: string | undefined): void {
  const swap: UndeclaredAnswer = { operationId: answering?.getStore(), sent, answered };
  log.warn(swap, 'An operation answered in place of an error code it does not declare.');
  for (const listener of listeners) listener(swap);
}

export function onUndeclaredAnswer(listener: UndeclaredAnswerListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
