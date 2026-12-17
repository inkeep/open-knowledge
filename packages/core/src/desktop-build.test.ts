import { expect, test } from 'vitest';
import { compile, decodeDesktopBuild, requireMatchingBuild } from './desktop-build.ts';

const inputs = {
  command: 'build',
  purpose: 'local',
  sourceVersion: '0.0.0-unknown',
  buildId: 'a'.repeat(64),
} as const;
const origin = 'https://team.example';

test.each([
  ['', null],
  [' https://TEAM.example/path ', origin],
] as const)(
  'a self-managed build embeds %s independently of its slot',
  (embeddedOrigin, expected) => {
    const result = compile('self', { ...inputs, embeddedOrigin });
    expect(result.kind).toBe('checked');
    if (result.kind !== 'checked') throw new Error(result.message);
    expect(result.manifest).toEqual({
      intent: 'self',
      slot: 'oss',
      catalog: 'selected-only',
      rawVariant: null,
      updates: 'self-managed',
      embeddedOrigin: expected,
      format: 1,
      command: 'build',
      purpose: 'local',
      version: '0.0.0-unknown',
      buildSha: null,
      buildId: inputs.buildId,
      simulateOffline: false,
    });
    expect(decodeDesktopBuild(JSON.parse(result.bytes))).toEqual(result.manifest);
    expect(compile('self', { ...inputs, embeddedOrigin })).toEqual(result);
  },
);
test.each(['dev', 'build:desktop', 'build:dir', 'build:mac:unsigned'] as const)(
  'names the %s official recipe for a named self build',
  (entry) => {
    expect(compile('self', { ...inputs, rawVariant: 'beta', entry })).toMatchObject({
      kind: 'refused',
      message: expect.stringContaining(entry + ':official'),
    });
  },
);
test.each(['beta', 'legacy-beta'] as const)(
  'uses one effective version for %s with or without a stamp',
  (rawVariant) => {
    const build = {
      ...inputs,
      purpose: 'distribution',
      embeddedOrigin: origin,
      rawVariant,
    } as const;
    expect(compile('official', build)).toMatchObject({
      kind: 'checked',
      manifest: {
        slot: rawVariant === 'beta' ? 'beta' : 'stable',
        rawVariant,
        version: '0.0.0-beta.0',
      },
    });
    expect(compile('official', { ...build, releaseVersion: '1.1.3-beta.4' })).toMatchObject({
      manifest: { version: '1.1.3-beta.4' },
    });
  },
);
test('only distribution requires an origin and QA preserves the requested beta', () => {
  expect(compile('official', { ...inputs, purpose: 'distribution' })).toMatchObject({
    kind: 'refused',
    reason: 'missing-origin',
  });
  expect(
    compile('official', { ...inputs, purpose: 'isolated-qa', rawVariant: 'beta' }),
  ).toMatchObject({ manifest: { slot: 'beta', updates: 'vendor', embeddedOrigin: null } });
  expect(compile('official', { ...inputs, command: 'serve', purpose: 'local-dev' })).toMatchObject({
    manifest: { slot: 'cloud', rawVariant: null },
  });
  for (const purpose of ['distribution', 'isolated-qa'] as const) {
    expect(
      compile('official', { ...inputs, purpose, embeddedOrigin: 'file:///private' }),
    ).toMatchObject({ kind: 'refused', reason: 'embedded-origin' });
  }
  expect(compile('self', { ...inputs, embeddedOrigin: 'not a server' })).toMatchObject({
    kind: 'refused',
    reason: 'embedded-origin',
  });
  expect(
    compile('official', {
      ...inputs,
      purpose: 'distribution',
      embeddedOrigin: origin,
      releaseVersion: 'invalid',
    }),
  ).toMatchObject({ kind: 'refused', reason: 'version' });
});
test('packaging checks every input and rejects unrecognized fields', () => {
  const result = compile('official', {
    ...inputs,
    embeddedOrigin: origin,
    purpose: 'distribution',
    rawVariant: 'legacy-beta',
  });
  if (result.kind !== 'checked') throw new Error(result.message);
  const expected = result.manifest;
  expect(requireMatchingBuild(expected, expected)).toEqual(expected);
  for (const [field, wrong] of Object.entries({
    format: 2,
    intent: 'self',
    slot: 'cloud',
    rawVariant: 'stable',
    embeddedOrigin: 'https://elsewhere.example',
    updates: 'self-managed',
    purpose: 'isolated-qa',
    catalog: 'selected-only',
    version: '1.0.0',
    buildId: 'b'.repeat(64),
    buildSha: 'c'.repeat(40),
    simulateOffline: true,
    command: 'serve',
    unknown: true,
  })) {
    expect(() => requireMatchingBuild({ ...expected, [field]: wrong }, expected), field).toThrow(
      'desktop-build.json',
    );
  }
});
