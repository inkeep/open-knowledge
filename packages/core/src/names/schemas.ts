import * as z from 'zod';
import { parseCloudBrainId, parseCloudServer, parseDeviceBrainId } from './references.ts';

function parsedBy<T>(parse: (value: string) => T | undefined, message: string) {
  return z.string().transform((value, ctx): T => {
    const parsed = parse(value);
    if (parsed !== undefined) return parsed;
    ctx.issues.push({ code: 'custom', message, input: value });
    return z.NEVER;
  });
}

export const DeviceBrainIdSchema = parsedBy(parseDeviceBrainId, 'Not a brain ID.');

export const CloudBrainIdSchema = parsedBy(parseCloudBrainId, 'Not a brain ID.');

export const CloudServerSchema = parsedBy(parseCloudServer, 'Not an http or https address.');

export const CloudAccountRefSchema = z.object({
  server: CloudServerSchema,
  accountId: z.string(),
});

const deviceBrainFields = { host: z.literal('device'), brainId: DeviceBrainIdSchema };

export const DeviceBrainIdentitySchema = z.object(deviceBrainFields);

export const CloudBrainIdentitySchema = z.object({
  host: z.literal('cloud'),
  server: CloudServerSchema,
  brainId: CloudBrainIdSchema,
});

export const BrainIdentitySchema = z.discriminatedUnion('host', [
  DeviceBrainIdentitySchema,
  CloudBrainIdentitySchema,
]);

const cloudPlaceFields = {
  host: z.literal('cloud'),
  account: CloudAccountRefSchema,
  workspaceId: z.string(),
};

export const CloudPlaceRefSchema = z.object(cloudPlaceFields);

export const PlaceRefSchema = z.discriminatedUnion('host', [
  z.object({ host: z.literal('device') }),
  CloudPlaceRefSchema,
]);

export const BrainRefSchema = z.discriminatedUnion('host', [
  z.object(deviceBrainFields),
  z.object({ ...cloudPlaceFields, brainId: CloudBrainIdSchema }),
]);
