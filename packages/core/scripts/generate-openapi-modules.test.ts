import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localApiOpenApiDocument } from '../src/local-api-openapi.ts';
import { publicApiOpenApiDocument } from '../src/public-api-openapi.ts';
import { generateOpenApiModules, OPENAPI_MODULES } from './generate-openapi-modules.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function packageRootWith(document: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-openapi-modules-'));
  roots.push(root);
  mkdirSync(join(root, 'openapi'));
  mkdirSync(join(root, 'src'));
  for (const { snapshot } of OPENAPI_MODULES) {
    writeFileSync(join(root, snapshot), `${JSON.stringify(document, null, 2)}\n`);
  }
  return root;
}

describe('generateOpenApiModules', () => {
  it('writes modules that export the committed documents', () => {
    expect(publicApiOpenApiDocument).toEqual(
      JSON.parse(readFileSync(new URL('../openapi/public-api.v1.json', import.meta.url), 'utf8')),
    );
    expect(localApiOpenApiDocument).toEqual(
      JSON.parse(readFileSync(new URL('../openapi/local-api.v1.json', import.meta.url), 'utf8')),
    );
  });

  it('rewrites a stale module and leaves a current one alone', () => {
    const root = packageRootWith({ version: 1 });
    expect(generateOpenApiModules(root)).toEqual(OPENAPI_MODULES.map(({ module }) => module));
    expect(generateOpenApiModules(root)).toEqual([]);
    const [first] = OPENAPI_MODULES;
    writeFileSync(join(root, first.snapshot), JSON.stringify({ version: 2 }));
    expect(generateOpenApiModules(root)).toEqual([first.module]);
    expect(readFileSync(join(root, first.module), 'utf8')).toContain('{"version":2}');
  });
});
