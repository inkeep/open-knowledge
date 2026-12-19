import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { diagnosticsRecord } from '../settings/list.ts';
import { localServer } from './admission.ts';

export const SERVER_DIAGNOSTICS_PATH = '/v1/local/server/diagnostics';
export const INSTANCE_SECRET_HEADER = 'openknowledge-retire-secret';

const recording = z
  .strictObject({
    record: diagnosticsRecord.schema.describe('Whether this server records new local diagnostics.'),
  })
  .meta({ id: 'LocalServerDiagnostics' });

export const updateServerDiagnostics = procedure(
  {
    method: 'PUT',
    path: SERVER_DIAGNOSTICS_PATH,
    operationId: 'local_server_diagnostics_replace',
    summary: 'Update diagnostic recording',
    description:
      'Updates diagnostic recording for the current server instance and returns the new value. Available only on managed servers.',
    tags: ['Server'],
  },
  {
    permission: localServer('managed-instance'),
    stability: 'stable',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(recording)
  .output(recording);
