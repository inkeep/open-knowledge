import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  OK_ROOT,
  PROMOTION_WORKFLOW,
  packagedSmokeImports,
} from './packaged-smoke-build.reads.mjs';

describe('the fast-tier DMG smoke builds the workspace packages its harness loads', () => {
  test('its build covers every workspace package the packaged specs load at runtime', () => {
    const { imported, errors } = packagedSmokeImports();
    expect(errors).toEqual([]);
    expect(imported).toContain('@inkeep/openknowledge-core');

    const workspaceDeps = new Map(
      readdirSync(join(OK_ROOT, 'packages'))
        .filter((dir) => existsSync(join(OK_ROOT, 'packages', dir, 'package.json')))
        .map((dir) => {
          const pkg = JSON.parse(
            readFileSync(join(OK_ROOT, 'packages', dir, 'package.json'), 'utf8'),
          );
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          return [
            pkg.name,
            Object.keys(deps).filter((name) => deps[name].startsWith('workspace:')),
          ];
        }),
    );
    const { steps } = parse(readFileSync(join(OK_ROOT, PROMOTION_WORKFLOW), 'utf8')).jobs[
      'smoke-fast-tier-candidate'
    ];
    const buildIndex = steps.findIndex((step) => /\bturbo\s+run\s+build\b/.test(step.run ?? ''));
    expect(buildIndex).toBeGreaterThan(-1);
    expect(buildIndex).toBeLessThan(steps.findIndex((step) => step.name === 'Smoke the DMG'));
    const built = new Set();
    const pending = [...steps[buildIndex].run.matchAll(/--filter=(\S+)/g)].map((m) => m[1]);
    while (pending.length > 0) {
      const name = pending.pop();
      if (built.has(name)) continue;
      built.add(name);
      pending.push(...(workspaceDeps.get(name) ?? []));
    }
    expect([...imported].filter((name) => !built.has(name))).toEqual([]);
  });
});
