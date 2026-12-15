import { describe, expect, test } from 'vitest';
import { parseCloudBrainId, parseCloudServer, parseDeviceBrainId } from './references.ts';
import {
  BrainIdentitySchema,
  BrainRefSchema,
  CloudBrainIdSchema,
  CloudServerSchema,
  DeviceBrainIdSchema,
  PlaceRefSchema,
} from './schemas.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PREFIXED_BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';
const ACCOUNT_ID = 'usr_k3v9x2m4q8w1';
const WORKSPACE_ID = 'wsp_7d1e4a90-2c6b-4f3e-9a51-0b8c2d7e6f14';

const BRAIN_ID_INPUTS = [
  BRAIN_ID,
  BRAIN_ID.toUpperCase(),
  PREFIXED_BRAIN_ID,
  'local',
  'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
  '',
  ` ${BRAIN_ID}`,
];

const SERVER_INPUTS = [
  'https://app.example',
  'https://App.Example:443/brains/x?y=1#z',
  'http://localhost:3000/',
  'ok-app://localhost',
  'not an address',
  '',
];

describe('an id or server schema refuses exactly what its names parse function refuses', () => {
  test.each([
    ['a brain on this computer', DeviceBrainIdSchema, parseDeviceBrainId, BRAIN_ID_INPUTS],
    ['a Cloud brain', CloudBrainIdSchema, parseCloudBrainId, BRAIN_ID_INPUTS],
    ['a Cloud server', CloudServerSchema, parseCloudServer, SERVER_INPUTS],
  ] as const)('%s', (_subject, schema, parse, inputs) => {
    for (const input of inputs) {
      const parsed = schema.safeParse(input);
      expect(parsed.success ? parsed.data : undefined, input).toBe(parse(input));
    }
  });

  test('the fixtures reach both outcomes', () => {
    expect(CloudServerSchema.safeParse('https://App.Example:443/brains/x').data).toBe(
      'https://app.example',
    );
    expect(CloudServerSchema.safeParse('ok-app://localhost').success).toBe(false);
  });

  test('a value that is not text is refused', () => {
    expect(DeviceBrainIdSchema.safeParse(42).success).toBe(false);
    expect(CloudServerSchema.safeParse(null).success).toBe(false);
  });
});

describe('whole references', () => {
  test('a brain identity names its host, and a Cloud one its server, in one spelling', () => {
    expect(BrainIdentitySchema.parse({ host: 'device', brainId: BRAIN_ID })).toEqual({
      host: 'device',
      brainId: BRAIN_ID,
    });
    expect(
      BrainIdentitySchema.parse({
        host: 'cloud',
        server: 'https://App.Example/brains/x',
        brainId: PREFIXED_BRAIN_ID,
      }),
    ).toEqual({ host: 'cloud', server: 'https://app.example', brainId: PREFIXED_BRAIN_ID });
  });

  test('a Cloud brain identity without a server is refused', () => {
    expect(BrainIdentitySchema.safeParse({ host: 'cloud', brainId: BRAIN_ID }).success).toBe(false);
  });

  test('a reference read out of a larger record keeps only its own fields', () => {
    expect(
      BrainIdentitySchema.parse({ host: 'device', brainId: BRAIN_ID, name: 'Notes', server: 'x' }),
    ).toEqual({ host: 'device', brainId: BRAIN_ID });
  });

  test('a Cloud brain reference carries the account and the workspace it is shown under', () => {
    const cloudBrain = {
      host: 'cloud',
      account: { server: 'https://app.example/', accountId: ACCOUNT_ID },
      workspaceId: WORKSPACE_ID,
      brainId: BRAIN_ID,
    };
    expect(BrainRefSchema.parse(cloudBrain)).toEqual({
      ...cloudBrain,
      account: { server: 'https://app.example', accountId: ACCOUNT_ID },
    });
    expect(BrainRefSchema.safeParse({ ...cloudBrain, workspaceId: undefined }).success).toBe(false);
    expect(PlaceRefSchema.parse({ host: 'device' })).toEqual({ host: 'device' });
  });
});
