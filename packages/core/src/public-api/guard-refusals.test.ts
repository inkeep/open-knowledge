import { expect, test } from 'vitest';
import { brainPublicApiRoute } from './brain-routes.ts';
import {
  type LocalGuardCause,
  listedGuardRefusal,
  listsLocalGuardRefusal,
} from './guard-refusals.ts';

const FOLDER_SYNC_READ = '/v1/brains/local/folder-sync/capabilities';

const LOCAL_ONLY_ANSWERS: readonly {
  readonly cause: LocalGuardCause;
  readonly code: string;
  readonly data: unknown;
}[] = [
  {
    cause: 'brain-mismatch',
    code: 'MISDIRECTED_REQUEST',
    data: { type: 'urn:openknowledge:error:brain-mismatch' },
  },
  {
    cause: 'brain-opening',
    code: 'SERVICE_UNAVAILABLE',
    data: {
      reason: 'unavailable',
      type: 'urn:openknowledge:error:brain-busy',
      detail: 'Send the same request again in a few seconds.',
      committed: false,
      retryAfterSeconds: 2,
    },
  },
];

test.each(LOCAL_ONLY_ANSWERS)(
  'a folder sync operation lists the local-only $cause refusal for a local server, and Cloud matching does not list its answer',
  ({ cause, code, data }) => {
    const route = brainPublicApiRoute('GET', FOLDER_SYNC_READ);
    if (route === undefined) throw new Error(`${FOLDER_SYNC_READ} is not a brain route`);
    const operation = {
      operationId: route.operationId,
      method: route.method,
      path: `/v1/brains/{brainId}/${route.suffix}`,
      effect: route.effect,
    };
    expect({
      local: listsLocalGuardRefusal(cause, 'GET', FOLDER_SYNC_READ),
      cloud: listedGuardRefusal(operation, code, data),
    }).toEqual({ local: true, cloud: undefined });
  },
);
