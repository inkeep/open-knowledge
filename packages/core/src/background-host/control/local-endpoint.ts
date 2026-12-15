import { z } from 'zod';

export const LOCAL_ENDPOINT_REQUEST = 'local-endpoint';

export const LocalEndpointRequestSchema = z.strictObject({});

export const LocalEndpointReplySchema = z.object({
  origin: z.string().regex(/^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
  capability: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  fingerprint256: z.string().regex(/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/),
  offersStartAtLogin: z.boolean(),
});

export type LocalEndpointValue = z.infer<typeof LocalEndpointReplySchema>;
