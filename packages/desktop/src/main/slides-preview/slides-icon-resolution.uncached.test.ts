import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { LocalSlidesRuntime } from '../cloud/local-deck.ts';
import { createLocalSlidevStarter } from '../cloud/local-slidev-starter.ts';
import { workspaceSlidevToolchain } from '../cloud/slidev-toolchain.test-helper.ts';
import { PreviewRuntimeStartError } from './manager.ts';

function collection(prefix: string, name: string) {
  return JSON.stringify({
    prefix,
    icons: { [name]: { body: `<circle data-source="parent-${prefix}" cx="8" cy="8" r="7"/>` } },
  });
}

test('slide previews load only bundled icon collections for code blocks and deck text', {
  timeout: 120_000,
}, async ({ onTestFinished, signal }) => {
  const container = await mkdtempDisposable(join(tmpdir(), 'slidev-icons-'));
  let started: Promise<LocalSlidesRuntime> | undefined;
  onTestFinished(async () => {
    await started?.then(
      (runtime) => runtime.stop(),
      (error: unknown) =>
        error instanceof PreviewRuntimeStartError ? error.cleanup.stop() : undefined,
    );
    await container.remove();
  });
  const workspace = join(container.path, 'workspace-parent', 'cloud-slides');
  await mkdir(workspace, { recursive: true });
  const packages = join(container.path, 'node_modules', '@iconify-json');
  for (const [prefix, name] of [
    ['vscode-icons', 'file-type-typescript'],
    ['mdi', 'home'],
  ]) {
    const directory = join(packages, prefix);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'icons.json'), collection(prefix, name));
  }
  const lucide = join(packages, 'lucide');
  await mkdir(lucide);
  await writeFile(join(lucide, 'package.json'), '{"main":"index.mjs"}');
  await writeFile(
    join(lucide, 'index.mjs'),
    `import { writeFileSync } from 'node:fs';
     writeFileSync(new URL('./loaded', import.meta.url), '');
     export const icons = ${collection('lucide', 'star')};`,
  );

  signal.throwIfAborted();
  started = LocalSlidesRuntime.start(
    {
      projectId: 'project',
      docId: 'deck',
      epoch: 'initial',
      seq: 0,
      name: storedDocumentPath('deck.md'),
      content: [
        '---',
        'slides: true',
        '---',
        '# Icons',
        '',
        'x i-mdi-home x i-lucide-star x',
        'x i-carbon-sun i-ph-heart i-svg-spinners-180-ring i-slidev-logo p-7 x',
        '',
        '```ts',
        'const value = 1',
        '```',
      ].join('\n'),
      assets: [],
    },
    createLocalSlidevStarter({
      toolchain: workspaceSlidevToolchain(),
      isPackaged: false,
      nodeExecutable: process.execPath,
    }),
    workspace,
  );
  const runtime = await started;
  signal.throwIfAborted();

  async function get(path: string) {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      headers: { 'openknowledge-slidev-compiler': runtime.upstreamToken },
      signal,
    });
    expect(response.status, path).toBe(200);
    return response.text();
  }

  function dependency(module: string, name: string) {
    const path = Array.from(module.matchAll(/from "([^"]+)"/g), (match) => match[1]).find((id) =>
      id.includes(name),
    );
    if (!path) throw new Error(`Missing slide dependency ${name}`);
    return get(path);
  }

  const facade = await get('/@slidev/slides/1/md');
  const slide = await dependency(facade, '__slidev_1.md');
  const wrapper = await dependency(slide, 'CodeBlockWrapper.vue');
  const title = await dependency(wrapper, 'TitleIcon.vue');
  expect(title).toContain('i-vscode-icons:file-type-typescript');
  const clipboard = await dependency(wrapper, '~icons/ph/clipboard');
  expect(clipboard).toContain('svg');
  expect(clipboard).toContain('path');

  const css = await get('/__uno.css');
  await runtime.stop();
  expect(css).toContain('.p-7{');
  for (const icon of ['carbon-sun', 'ph-heart', 'svg-spinners-180-ring', 'slidev-logo']) {
    expect(css, icon).toMatch(new RegExp(`\\.i-${icon}\\{[^}]*data:image/svg`));
  }
  expect.soft(css.match(/parent-(?:vscode-icons|mdi|lucide)/g)).toBeNull();
  expect.soft(css.match(/\.i-(?:vscode-icons|mdi-home|lucide-star)/g)).toBeNull();
  expect(await readdir(lucide)).not.toContain('loaded');
});
