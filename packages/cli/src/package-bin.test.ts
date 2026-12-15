import { CLI_NAME } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import pkgJson from '../package.json' with { type: 'json' };

describe('published bin map', () => {
  test('installs only the openknowledge command, pointing at the CLI entry', () => {
    expect(pkgJson.bin).toEqual({ openknowledge: 'dist/cli.mjs' });
  });

  test('the installed command is the name the CLI reports for itself', () => {
    expect(Object.keys(pkgJson.bin)).toEqual([CLI_NAME]);
  });
});
