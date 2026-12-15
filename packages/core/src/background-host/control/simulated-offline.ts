import { z } from 'zod';

export const SIMULATED_OFFLINE_REQUEST = 'simulated-offline';

export const SimulatedOfflineRequestSchema = z.strictObject({
  enabled: z.boolean().optional().meta({
    description:
      'The value to set Simulate Offline to. Leave it out to read the value without changing it.',
  }),
});

export type SimulatedOfflineRequest = z.infer<typeof SimulatedOfflineRequestSchema>;

export const SimulatedOfflineReplySchema = z.object({
  enabled: z.boolean().meta({
    description:
      'Whether Simulate Offline is on once the request is answered: the value it was set to, or the value read. While it is on, the windows’ Cloud traffic through the local endpoint is answered as if the Cloud could not be reached.',
  }),
});

export type SimulatedOfflineReply = z.infer<typeof SimulatedOfflineReplySchema>;
