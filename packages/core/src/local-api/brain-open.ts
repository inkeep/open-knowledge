import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { localServer } from './admission.ts';

const BrainOpenRetrySuccessSchema = z.strictObject({
  started: z.boolean().meta({
    description:
      'Whether the server is reimporting files or checking the new copy. Includes imports started by another client.',
  }),
});

const retryBrainOpen = procedure(
  {
    method: 'POST',
    path: '/v1/local/brain-open/retry',
    operationId: 'local_brainOpen_retry',
    summary: 'Reimport files after a failed check',
    description:
      'Retries a failed file check by discarding the incomplete import and reloading the brain from disk. Open editors reload. Returns `started: true` while the import starts, runs or completes verification. Returns `false` if the check did not fail or the server cannot retry.',
    tags: ['Brain open'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
).output(BrainOpenRetrySuccessSchema);

export const localBrainOpenContract = {
  retry: retryBrainOpen,
};
