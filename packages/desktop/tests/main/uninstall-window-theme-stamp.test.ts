import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { uninstallPageUrl } from '../../src/main/uninstall-window.ts';

const UNINSTALL_PREPAINT_SCRIPT = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../../app/prepaint/uninstall-prepaint.js'),
  'utf8',
);

function runEntryScripts(search: string): Set<string> {
  const classes = new Set<string>();
  const sandbox = {
    URLSearchParams,
    location: { search },
    document: {
      documentElement: {
        classList: {
          add: (name: string) => {
            classes.add(name);
          },
        },
      },
    },
  };
  runInNewContext(UNINSTALL_PREPAINT_SCRIPT, sandbox);
  return classes;
}

function entrySearchFor(theme: 'light' | 'dark'): string {
  return new URL(uninstallPageUrl(theme)).search;
}

describe('the uninstall page theme stamp', () => {
  it('applies dark when main resolved the app to dark', () => {
    expect(runEntryScripts(entrySearchFor('dark')).has('dark')).toBe(true);
  });

  it('stays light when main resolved the app to light', () => {
    expect(runEntryScripts(entrySearchFor('light')).has('dark')).toBe(false);
  });

  it('stays light with no query rather than reading the OS preference', () => {
    expect(runEntryScripts('').has('dark')).toBe(false);
  });

  it('stays light on an unrecognized value', () => {
    expect(runEntryScripts('?theme=sepia').has('dark')).toBe(false);
  });
});
