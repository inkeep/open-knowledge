import { AsyncLocalStorage } from 'node:async_hooks';
import type { OperationTracing } from './operation-tracing.ts';

export interface RecordedOperation {
  name: string;
  parent?: RecordedOperation;
  attributes: Record<string, string | number | boolean>;
  exceptions: unknown[];
  ended: number;
}

export function recordingOperations() {
  const active = new AsyncLocalStorage<RecordedOperation>();
  const records: RecordedOperation[] = [];
  const tracing: OperationTracing = {
    startActiveSpan(name, callback) {
      const record: RecordedOperation = {
        name,
        parent: active.getStore(),
        attributes: {},
        exceptions: [],
        ended: 0,
      };
      records.push(record);
      return active.run(record, () =>
        callback({
          setAttribute(key, value) {
            record.attributes[key] = value;
          },
          recordException(error) {
            record.exceptions.push(error);
          },
          end() {
            record.ended++;
          },
        }),
      );
    },
  };
  return { records, tracing };
}
