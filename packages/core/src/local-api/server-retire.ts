import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { localServer } from './admission.ts';

export const LOCAL_SERVER_RETIRE_PATH = '/v1/local/server/retire';

export const retireLocalServer = procedure(
  {
    method: 'POST',
    path: LOCAL_SERVER_RETIRE_PATH,
    operationId: 'local_server_retire',
    summary: 'Stop this server',
    description:
      'Asks this server to save its work and stop. Returns before the server stops. Retrying is safe.',
    tags: ['Server'],
  },
  {
    permission: localServer('managed-instance'),
    stability: 'stable',
    effect: 'action',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .output(
    z.object({ accepted: z.literal(true).describe('Whether the server accepted the request.') }),
  );
