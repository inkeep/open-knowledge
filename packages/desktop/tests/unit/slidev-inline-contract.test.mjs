import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertParserNotShipped,
  assertSlidevInlined,
  findBareSlidevImports,
} from '../../scripts/lib/slidev-inline-contract.mjs';

const desktopRoot = join(import.meta.dirname, '../..');

let root;
beforeEach(() => {
  root = mkdtempSync(resolve(tmpdir(), 'ok-slidev-inline-'));
  mkdirSync(resolve(root, 'out/main/chunks'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (path, text) => writeFileSync(resolve(root, path), text);

describe('slidev inline contract', () => {
  it('holds for the real desktop manifest', () => {
    const manifest = JSON.parse(readFileSync(resolve(desktopRoot, 'package.json'), 'utf8'));
    expect(() => assertParserNotShipped(manifest)).not.toThrow();
  });

  it('refuses a parser declared as a shipped dependency, even at the matching pin', () => {
    expect(() =>
      assertParserNotShipped({
        dependencies: { '@slidev/parser': '53.0.0' },
        devDependencies: { '@slidev/parser': '53.0.0' },
      }),
    ).toThrow('@slidev/parser must be a desktop devDependency');
    expect(() =>
      assertParserNotShipped({
        optionalDependencies: { '@slidev/parser': '53.0.0' },
        devDependencies: { '@slidev/parser': '53.0.0' },
      }),
    ).toThrow('@slidev/parser must be a desktop devDependency');
  });

  it('reports built main chunks that import @slidev/ at runtime instead of inlining it', () => {
    const out = resolve(root, 'out/main');
    write('out/main/app-main.js', 'const route = "/@slidev/title-renderer.md";');
    write('out/main/chunks/admission.js', 'import { load } from "yaml";');
    write(
      'out/main/chunks/admission.js.map',
      '{"sourcesContent":["from \'@slidev/parser/core\'"]}',
    );
    write(
      'out/main/chunks/message.js',
      'throw new Error("@slidev/parser must be a desktop devDependency");',
    );
    write(
      'out/main/chunks/doc.js',
      '/**\n * `@slidev/parser` stays apart from `@slidev/cli`.\n */',
    );
    write('out/main/chunks/prefixed.js', 'prerequire("@slidev/x");');
    write('out/main/chunks/suffixed.js', "requireSlidev('@slidev/cli');");
    write('out/main/chunks/prose.js', 'const note = \'is required ("@slidev/cli")\';');
    write('out/main/chunks/inner.js', 'x__require("@slidev/x");');
    expect(findBareSlidevImports(out)).toEqual([]);
    write('out/main/chunks/static.js', "import { parseSync } from '@slidev/parser/core';");
    write('out/main/chunks/dynamic.mjs', 'await import("@slidev/parser")');
    write('out/main/chunks/required.cjs', "require('@slidev/types')");
    write('out/main/chunks/interop.js', 'const types = __require("@slidev/types");');
    write('out/main/chunks/renamed.js', 'const types = __require$1("@slidev/types");');
    write('out/main/chunks/side-effect.js', 'import "@slidev/types";');
    write('out/main/chunks/side-effect-min.js', 'import{a as b}from"x";import"@slidev/types";');
    const found = findBareSlidevImports(out);
    expect(found.map(({ file }) => file)).toEqual([
      join('chunks', 'dynamic.mjs'),
      join('chunks', 'interop.js'),
      join('chunks', 'renamed.js'),
      join('chunks', 'required.cjs'),
      join('chunks', 'side-effect-min.js'),
      join('chunks', 'side-effect.js'),
      join('chunks', 'static.js'),
    ]);
    expect(found.find(({ file }) => file === join('chunks', 'interop.js'))?.match).toBe(
      '__require("@slidev/types"',
    );
  });

  it('checks the manifest and the built chunks of a desktop directory together', () => {
    write('package.json', JSON.stringify({ devDependencies: { '@slidev/parser': '53.0.0' } }));
    write('out/main/chunks/admission.js', 'import { load } from "yaml";');
    expect(() => assertSlidevInlined(root)).not.toThrow();
    write('out/main/chunks/admission.js', "import { parseSync } from '@slidev/parser/core';");
    expect(() => assertSlidevInlined(root)).toThrow(
      `${join('chunks', 'admission.js')} (from '@slidev/parser/core')`,
    );
    write('out/main/chunks/admission.js', 'import { load } from "yaml";');
    write('package.json', JSON.stringify({ dependencies: { '@slidev/parser': '53.0.0' } }));
    expect(() => assertSlidevInlined(root)).toThrow('must be a desktop devDependency');
  });
});
