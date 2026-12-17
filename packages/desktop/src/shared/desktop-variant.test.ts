import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  DESKTOP_VARIANTS,
  type DesktopVariantName,
  parseDesktopVariantName,
} from './desktop-variant.ts';

describe('desktop variant identities', () => {
  test('keeps Stable on every existing identity', () => {
    expect(DESKTOP_VARIANTS.stable).toMatchObject({
      appId: 'com.inkeep.open-knowledge',
      productName: 'OpenKnowledge',
      artifactName: 'OpenKnowledge',
      protocolScheme: 'openknowledge',
      updateChannel: 'latest',
      cliCommandName: 'openknowledge',
      retiredCliCommandNames: ['ok', 'open-knowledge'],
    });
  });

  test('gives every variant a disjoint persistent identity', () => {
    const identities = [
      DESKTOP_VARIANTS.stable,
      DESKTOP_VARIANTS.beta,
      DESKTOP_VARIANTS.cloud,
      DESKTOP_VARIANTS.oss,
    ];
    const keys: Array<keyof (typeof identities)[number]> = [
      'appId',
      'productName',
      'artifactName',
      'packageName',
      'protocolScheme',
      'updateChannel',
      'linuxExecutableName',
      'cliCommandName',
    ];
    for (const key of keys) {
      expect(new Set(identities.map((identity) => identity[key])).size).toBe(identities.length);
    }
    const retiredNames = identities.flatMap((identity) => identity.retiredCliCommandNames);
    expect(new Set(retiredNames).size).toBe(retiredNames.length);
    for (const identity of identities) {
      expect(retiredNames).not.toContain(identity.cliCommandName);
    }
    expect(DESKTOP_VARIANTS.beta).toMatchObject({
      cliCommandName: 'openknowledge-beta',
      retiredCliCommandNames: ['ok-beta', 'open-knowledge-beta'],
    });
    expect(DESKTOP_VARIANTS.cloud).toMatchObject({
      cliCommandName: 'openknowledge-cloud',
      retiredCliCommandNames: ['ok-cloud', 'open-knowledge-cloud'],
    });
  });

  test('takes each product deep-link scheme from the shared desktop product', () => {
    expect(DESKTOP_VARIANTS.stable.protocolScheme).toBe(DESKTOP_PRODUCTS.stable.protocolScheme);
    expect(DESKTOP_VARIANTS.beta.protocolScheme).toBe(DESKTOP_PRODUCTS.beta.protocolScheme);
    expect(DESKTOP_VARIANTS.beta.protocolScheme).toBe('openknowledge-beta');
    expect(DESKTOP_VARIANTS.oss).toMatchObject({
      name: 'oss',
      cliCommandName: 'openknowledge-oss',
      mcpServerName: 'openknowledge-oss',
      protocolScheme: 'openknowledge-oss',
      artifactName: 'OpenKnowledge-OSS',
      instanceLabel: 'OSS',
      updateChannel: null,
      feedChannel: null,
      gatewayPort: 24821,
      discoverySkillDirName: 'openknowledge-oss',
    });
    expect(() => parseDesktopVariantName('oss')).toThrow('OK_DESKTOP_VARIANT');
  });

  test('keeps legacy Beta on the original identity and manifest contract', () => {
    expect(DESKTOP_VARIANTS['legacy-beta']).toEqual({
      ...DESKTOP_VARIANTS.stable,
      updateChannel: 'beta',
      feedChannel: 'beta',
    });
    expect(DESKTOP_VARIANTS.beta.feedChannel).toBe('beta-product');
  });

  test.each<[string | undefined, DesktopVariantName]>([
    [undefined, 'stable'],
    ['', 'stable'],
    [' BETA ', 'beta'],
    ['legacy-beta', 'legacy-beta'],
    ['cloud', 'cloud'],
  ])('parses %j as %s', (raw, expected) => {
    expect(parseDesktopVariantName(raw)).toBe(expected);
  });

  test('rejects unknown variants before a build starts', () => {
    expect(() => parseDesktopVariantName('nightly')).toThrow(/stable, beta, legacy-beta, or cloud/);
  });
});
