import { z } from 'zod';

export const SettingsTopicEventSchema = z.object({
  kind: z.literal('changed').meta({
    description:
      'Device settings, settings for a brain on this computer, your settings or your custom themes may have changed. Read the resources you use again. It carries no values. It is published when the background process’s event stream sends `settings`, at the same moment.',
  }),
});

export type SettingsTopicEvent = z.infer<typeof SettingsTopicEventSchema>;
