import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CustomComponentManifestEntry } from '@inkeep/openknowledge-core';
import {
  type AnalyzedDefaultComponents,
  analyzeDefaultComponents,
} from '../src/custom-components-analyzer.ts';
import {
  APP_TSCONFIG_PATH,
  DEFAULT_COMPONENTS_MODULE_PATH,
  DEFAULT_COMPONENTS_SOURCE_PATH,
} from './generate-default-components.reads.ts';

const OK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export const DEFAULT_COMPONENTS_SOURCE = resolve(OK_ROOT, DEFAULT_COMPONENTS_SOURCE_PATH);
export const DEFAULT_COMPONENTS_MODULE = resolve(OK_ROOT, DEFAULT_COMPONENTS_MODULE_PATH);
const APP_TSCONFIG = resolve(OK_ROOT, APP_TSCONFIG_PATH);
const BIOME = resolve(OK_ROOT, 'node_modules/@biomejs/biome/bin/biome');

function renderModule(
  components: readonly CustomComponentManifestEntry[],
  hideRules: AnalyzedDefaultComponents['hideRules'],
): string {
  return [
    '// STOP: generated file. Regenerate it with `pnpm generate:default-components`. The generator overwrites edits here, and a test fails when this file is stale.',
    "import type { CustomComponentManifestEntry, PropHideRule } from '../custom-components.ts';",
    '',
    `export const DEFAULT_COMPONENTS: readonly CustomComponentManifestEntry[] = ${JSON.stringify(components, null, 2)};`,
    '',
    `export const DEFAULT_COMPONENT_HIDE_RULES: Readonly<Record<string, Readonly<Record<string, PropHideRule>>>> = ${JSON.stringify(hideRules, null, 2)};`,
    '',
  ].join('\n');
}

function formatModule(text: string): string {
  return execFileSync(
    process.execPath,
    [BIOME, 'format', `--stdin-file-path=${relative(OK_ROOT, DEFAULT_COMPONENTS_MODULE)}`],
    { cwd: OK_ROOT, input: text, encoding: 'utf8' },
  );
}

function undescribedProps(components: readonly CustomComponentManifestEntry[]): string[] {
  return components.flatMap(({ name, props }) =>
    props
      .filter(({ description }) => description === undefined)
      .map((prop) => `${name}.${prop.name}`),
  );
}

export function generateDefaultComponentsModule(options: { sourceText?: string } = {}): string {
  const { manifest, diagnostics, hideRules } = analyzeDefaultComponents(DEFAULT_COMPONENTS_SOURCE, {
    tsconfig: APP_TSCONFIG,
    ...options,
  });
  if (diagnostics.length > 0) {
    const lines = diagnostics.map(
      ({ filePath, line, message }) => `${relative(OK_ROOT, filePath)}:${line} ${message}`,
    );
    throw new Error(`Default components have problems:\n${lines.join('\n')}`);
  }
  const missing = manifest.components.filter(
    ({ description, example }) => description === undefined || example === undefined,
  );
  if (missing.length > 0) {
    throw new Error(
      `Every default component needs a TSDoc summary and an @example: ${missing.map(({ name }) => name).join(', ')}`,
    );
  }
  const undescribed = undescribedProps(manifest.components);
  if (undescribed.length > 0) {
    throw new Error(
      `Every default component prop needs a TSDoc description: ${undescribed.join(', ')}`,
    );
  }
  return formatModule(renderModule(manifest.components, hideRules));
}

export function isDefaultComponentsModuleCurrent(
  moduleText: string,
  options: { sourceText?: string } = {},
): boolean {
  return moduleText === generateDefaultComponentsModule(options);
}

if (import.meta.main) {
  const target = relative(OK_ROOT, DEFAULT_COMPONENTS_MODULE);
  if (process.argv.includes('--check')) {
    if (!isDefaultComponentsModuleCurrent(readFileSync(DEFAULT_COMPONENTS_MODULE, 'utf8'))) {
      console.error(
        `default-components: ${target} is stale. Run pnpm generate:default-components.`,
      );
      process.exit(1);
    }
    console.log(`default-components: ${target} is current`);
  } else {
    writeFileSync(DEFAULT_COMPONENTS_MODULE, generateDefaultComponentsModule());
    console.log(`default-components: wrote ${target}`);
  }
}
