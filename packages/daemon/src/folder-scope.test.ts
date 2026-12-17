import { execFileSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import type { Lane, RelPath } from './asset-model.ts';
import {
  createFolderRouter,
  createFolderScope,
  holdsRegularFile,
  mayAdmitFile,
  mayReadFile,
  scopedRouter,
} from './folder-scope.ts';
import { nameRouter } from './lane.ts';
import { createDaemonLogger } from './logger.ts';

describe('folder scope', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ok-folder-scope-'));
    mkdirSync(join(folder, '.agents/skills/example'), { recursive: true });
    writeFileSync(
      join(folder, '.agents/skills/example/SKILL.md'),
      '---\nname: example\ndescription: Example skill\n---\n\n# Example\n',
    );
    writeFileSync(join(folder, '.agents/skills/example/logo.png'), 'not-a-real-image');
    writeFileSync(join(folder, '.gitignore'), 'ignored.md\n');
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  test('uses project ignore rules and the secret floor', () => {
    const scope = createFolderScope(folder);
    expect(scope.refusal('ignored.md', 'page')).toBe('ignored');
    expect(scope.refusal('.env', 'page')).toBe('ignored');
    expect(scope.refusal('.env', 'file')).toBe('ignored');
    expect(scope.isDirExcluded('node_modules')).toBe(true);
    expect(scope.isDirExcluded('.git')).toBe(true);
    expect(scope.isDirExcluded('.worktrees')).toBe(true);
  });

  test('a removed nested allow rule excludes files before their first admission lookup', () => {
    mkdirSync(join(folder, 'secrets'));
    writeFileSync(join(folder, '.gitignore'), '*.md\n');
    writeFileSync(join(folder, 'secrets/.gitignore'), '!private.md\n');
    writeFileSync(join(folder, 'secrets/private.md'), '# Synthetic private document\n');
    expect(createFolderScope(folder).refusal('secrets/private.md', 'page')).toBeUndefined();
    const scope = createFolderScope(folder);
    expect(scope.admits({ lane: 'document', relPath: 'control.md' as RelPath })).toBe(false);
    unlinkSync(join(folder, 'secrets/.gitignore'));
    expect(scope.admits({ lane: 'document', relPath: 'secrets/private.md' as RelPath })).toBe(
      false,
    );
  });

  test.each(['.gitignore'])(
    '%s changes immediately exclude and readmit nested documents and attachments',
    (name) => {
      mkdirSync(join(folder, 'notes'));
      const scope = createFolderScope(folder);
      for (const path of ['notes/private.md', 'notes/private.png'])
        expect(mayAdmitFile(scope, path)).toBe(true);
      writeFileSync(join(folder, 'notes', name), 'private.*\n');
      expect(scope.documentAdmission('notes/private.md').kind).toBe('excluded');
      expect(scope.assetAdmission('notes/private.png' as RelPath).kind).toBe('excluded');
      expect(scope.documentAdmission('notes/control.md').kind).toBe('admitted');
      expect(scope.assetAdmission('notes/control.png' as RelPath).kind).toBe('admitted');
      writeFileSync(join(folder, 'notes', name), '');
      expect(scope.documentAdmission('notes/private.md').kind).toBe('admitted');
      expect(scope.assetAdmission('notes/private.png' as RelPath).kind).toBe('admitted');
      expect(scope.documentAdmission('notes/.env').kind).toBe('excluded');
      expect(scope.assetAdmission('notes/.env' as RelPath).kind).toBe('excluded');
    },
  );

  test('discovery keeps nested projects and secret files excluded while preserving skill assets', () => {
    mkdirSync(join(folder, 'nested/.openknowledge'), { recursive: true });
    writeFileSync(join(folder, 'nested/.openknowledge/config.yml'), 'version: 1\n');
    const scope = createFolderScope(folder);
    const discovery = scope.createDiscoverySnapshot();
    expect(discovery.isDirExcluded('nested')).toBe(true);
    expect(discovery.admits({ lane: 'document', relPath: 'nested/note.md' as RelPath })).toBe(
      false,
    );
    expect(discovery.admits({ lane: 'asset', relPath: 'nested/image.png' as RelPath })).toBe(false);
    expect(discovery.admits({ lane: 'asset', relPath: '.env' as RelPath })).toBe(false);
    expect(discovery.isDirExcluded('.agents')).toBe(false);
    expect(
      discovery.admits({ lane: 'asset', relPath: '.agents/skills/example/logo.png' as RelPath }),
    ).toBe(true);
    expect(scope.watcherExcluded('.agents/skills/example/logo.png')).toBe(false);
    expect(scope.watcherExcluded('node_modules/private.png')).toBe(true);
  });

  test('an ancestor leaf rule invalidates warmed nested document and attachment admission', () => {
    mkdirSync(join(folder, 'notes'));
    const scope = createFolderScope(folder);
    expect(scope.documentAdmission('notes/private.md').kind).toBe('admitted');
    expect(scope.assetAdmission('notes/private.png' as RelPath).kind).toBe('admitted');
    writeFileSync(join(folder, '.gitignore'), 'notes/private.*\n');
    expect(scope.documentAdmission('notes/private.md').kind).toBe('excluded');
    expect(scope.assetAdmission('notes/private.png' as RelPath).kind).toBe('excluded');
    expect(scope.documentAdmission('notes/control.md').kind).toBe('admitted');
    expect(scope.assetAdmission('notes/control.png' as RelPath).kind).toBe('admitted');
    writeFileSync(join(folder, '.gitignore'), '');
    expect(scope.documentAdmission('notes/private.md').kind).toBe('admitted');
    expect(scope.assetAdmission('notes/private.png' as RelPath).kind).toBe('admitted');
  });

  test('a nested attachment exclusion keeps applying when its parent folder can be searched but not listed', () => {
    const outer = join(folder, 'outer');
    const inner = join(outer, 'inner');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, '.gitignore'), 'private.png\n');
    writeFileSync(join(inner, 'private.png'), 'synthetic-private-image');
    writeFileSync(join(inner, 'public.png'), 'synthetic-public-image');
    const scope = createFolderScope(folder);
    const privatePath = 'outer/inner/private.png' as RelPath;
    const publicPath = 'outer/inner/public.png' as RelPath;
    expect(scope.assetAdmission(privatePath)).toEqual({ kind: 'excluded' });
    expect(scope.assetAdmission(publicPath)).toEqual({ kind: 'admitted' });
    const unlistable = new Set([outer, realpathSync.native(outer)]);
    const originalReaddir = fs.readdirSync;
    const listing = vi.spyOn(fs, 'readdirSync');
    onTestFinished(() => {
      listing.mockRestore();
      syncBuiltinESMExports();
    });
    listing.mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (unlistable.has(String(args[0])))
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${args[0]}'`), {
          code: 'EACCES',
        });
      return originalReaddir(...args);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();

    expect(() => readdirSync(outer)).toThrow(/EACCES/);
    expect(realpathSync.native(inner)).toBe(join(realpathSync.native(folder), 'outer', 'inner'));
    expect(readFileSync(join(inner, '.gitignore'), 'utf8')).toBe('private.png\n');
    expect(scope.assetAdmission(privatePath)).toEqual({ kind: 'excluded' });
    expect(scope.admits({ lane: 'asset', relPath: privatePath })).toBe(false);
    expect(scope.assetAdmission(publicPath)).toEqual({ kind: 'admitted' });
    expect(scope.admits({ lane: 'asset', relPath: publicPath })).toBe(true);
  });

  test('a nonregular nested rule file makes its branch admission unavailable while unrelated paths remain admitted', () => {
    mkdirSync(join(folder, 'private/.gitignore'), { recursive: true });
    const scope = createFolderScope(folder);
    expect(scope.documentAdmission('private/note.md').kind).toBe('unavailable');
    expect(scope.assetAdmission('private/image.png' as RelPath).kind).toBe('unavailable');
    expect(scope.documentAdmission('control.md').kind).toBe('admitted');
    expect(scope.assetAdmission('control.png' as RelPath).kind).toBe('admitted');
    rmSync(join(folder, 'private/.gitignore'), { recursive: true });
    expect(scope.documentAdmission('private/note.md').kind).toBe('admitted');
  });

  test('policy diagnostics keep native filesystem paths private while admission retains the cause', () => {
    const marker = 'synthetic-private-policy-owner';
    mkdirSync(join(folder, marker));
    const policy = join(folder, marker, '.gitignore');
    symlinkSync('.gitignore', policy);
    let serialized = '';
    const logger = createDaemonLogger('policy-diagnostic-test', {
      level: 'warn',
      destination: {
        write: (chunk: string) => {
          serialized += chunk;
        },
      },
    });
    const scope = createFolderScope(folder, () => false, logger);
    const admission = scope.documentAdmission(`${marker}/note.md`);
    expect(admission.kind).toBe('unavailable');
    if (admission.kind !== 'unavailable')
      throw new Error('The native policy error was not retained');
    expect(admission.error).toMatchObject({
      name: 'IgnorePolicyUnavailableError',
      cause: {
        code: 'ELOOP',
        path: join(realpathSync(folder), marker, '.gitignore'),
        message: expect.stringContaining(marker),
      },
    });
    expect(admission.error.cause).toBeInstanceOf(Error);
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain(folder);
    expect(JSON.parse(serialized.trim())).toMatchObject({
      event: 'folder.policy-unavailable',
      cause: 'ELOOP',
    });
    expect(() => mayReadFile(scope, `${marker}/note.md`)).toThrow();
    expect(serialized.trim().split('\n')).toHaveLength(1);
    expect(scope.documentAdmission('control.md').kind).toBe('admitted');
  });

  test('strict document admission keeps managed sidecars and former folder templates excluded', () => {
    const scope = createFolderScope(folder);
    const sidecar = '.openknowledge/skills/retired/SKILL.md' as RelPath;
    expect(scope.admits({ lane: 'document', relPath: sidecar })).toBe(false);
    expect(scope.documentAdmission(sidecar).kind).toBe('excluded');
    expect(mayReadFile(scope, sidecar)).toBe(false);
    expect(scope.documentAdmission('notes/.openknowledge/templates/example.md').kind).toBe(
      'excluded',
    );
  });

  test('nested skill policies withhold document and attachment bytes without losing the skill carveout', () => {
    const directory = '.agents/skills/example/references';
    mkdirSync(join(folder, directory), { recursive: true });
    const scope = createFolderScope(folder);
    const policy = join(folder, directory, '.gitignore');
    writeFileSync(policy, 'private.*\n');
    expect(scope.documentAdmission(`${directory}/private.md`).kind).toBe('excluded');
    expect(scope.assetAdmission(`${directory}/private.png` as RelPath).kind).toBe('excluded');
    expect(scope.documentAdmission(`${directory}/control.md`).kind).toBe('admitted');
    expect(scope.assetAdmission(`${directory}/control.png` as RelPath).kind).toBe('admitted');
    unlinkSync(policy);
    mkdirSync(policy);
    expect(scope.documentAdmission(`${directory}/control.md`).kind).toBe('unavailable');
    expect(scope.assetAdmission(`${directory}/control.png` as RelPath).kind).toBe('unavailable');
    rmSync(policy, { recursive: true });
    expect(scope.documentAdmission(`${directory}/private.md`).kind).toBe('admitted');
    expect(scope.assetAdmission(`${directory}/private.png` as RelPath).kind).toBe('admitted');
    expect(scope.documentAdmission('.agents/skills/example/SKILL.md').kind).toBe('admitted');
  });

  test('policy diagnostics report distinct failure categories once without retaining private paths', () => {
    mkdirSync(join(folder, 'synthetic-private-loop'));
    symlinkSync('.gitignore', join(folder, 'synthetic-private-loop/.gitignore'));
    mkdirSync(join(folder, 'synthetic-private-directory/.gitignore'), { recursive: true });
    let serialized = '';
    const logger = createDaemonLogger('policy-categories-test', {
      level: 'warn',
      destination: {
        write: (chunk: string) => {
          serialized += chunk;
        },
      },
    });
    const scope = createFolderScope(folder, () => false, logger);
    for (let query = 0; query < 10; query++) {
      expect(scope.documentAdmission('synthetic-private-loop/note.md').kind).toBe('unavailable');
      expect(scope.documentAdmission('synthetic-private-directory/note.md').kind).toBe(
        'unavailable',
      );
    }
    const rows = serialized
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows.map((row) => row.cause).sort()).toEqual(['ELOOP', 'nonregular-policy']);
    expect(serialized).not.toContain('synthetic-private');
    expect(serialized).not.toContain(folder);
    expect(scope.documentAdmission('control.md').kind).toBe('admitted');
  });

  test.runIf(process.platform === 'linux')(
    'ambiguous policy directories report a named cause without retaining private paths',
    () => {
      for (const spelling of ['\u01fa', 'A\u030a\u0301']) mkdirSync(join(folder, spelling));
      let serialized = '';
      const logger = createDaemonLogger('ambiguous-policy-test', {
        level: 'warn',
        destination: {
          write: (chunk: string) => {
            serialized += chunk;
          },
        },
      });
      const scope = createFolderScope(folder, () => false, logger);
      expect(scope.documentAdmission('\u00c5\u0301/note.md').kind).toBe('unavailable');
      expect(JSON.parse(serialized)).toMatchObject({
        event: 'folder.policy-unavailable',
        cause: 'ambiguous-policy-directory',
      });
      expect(serialized).not.toContain(folder);
      expect(serialized).not.toContain('\u00c5\u0301');
    },
  );

  test('saved Git exclude contents immediately exclude and readmit files through the same scope', () => {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
    }
    onTestFinished(() => vi.unstubAllEnvs());
    execFileSync('git', ['init', '-q'], { cwd: folder });
    configureTestGitRepository(folder);
    const global = join(folder, '.git', 'synthetic-global-ignore');
    writeFileSync(global, '');
    execFileSync('git', ['config', '--local', 'core.excludesfile', global], { cwd: folder });
    const scope = createFolderScope(folder);
    for (const source of [join(folder, '.git', 'info', 'exclude'), global]) {
      expect(scope.documentAdmission('private.md').kind).toBe('admitted');
      expect(scope.assetAdmission('private.png' as RelPath).kind).toBe('admitted');
      writeFileSync(source, 'private.*\n');
      expect(scope.documentAdmission('private.md').kind).toBe('excluded');
      expect(scope.assetAdmission('private.png' as RelPath).kind).toBe('excluded');
      expect(scope.documentAdmission('control.md').kind).toBe('admitted');
      expect(scope.assetAdmission('control.png' as RelPath).kind).toBe('admitted');
      writeFileSync(source, 'other.*\n');
      expect(scope.documentAdmission('private.md').kind).toBe('admitted');
      expect(scope.assetAdmission('private.png' as RelPath).kind).toBe('admitted');
      expect(scope.documentAdmission('other.md').kind).toBe('excluded');
      expect(scope.assetAdmission('other.png' as RelPath).kind).toBe('excluded');
      expect(scope.documentAdmission('control.md').kind).toBe('admitted');
      expect(scope.assetAdmission('control.png' as RelPath).kind).toBe('admitted');
      writeFileSync(source, '');
      expect(scope.documentAdmission('private.md').kind).toBe('admitted');
      expect(scope.assetAdmission('private.png' as RelPath).kind).toBe('admitted');
    }
  });

  test('the page lane admits Markdown, text files and discovered in-place skill documents only', () => {
    const scope = createFolderScope(folder);
    expect(scope.refusal('README.md', 'page')).toBeUndefined();
    expect(scope.isDirExcluded('.agents')).toBe(false);
    expect(scope.refusal('.agents/skills/example/SKILL.md', 'page')).toBeUndefined();
    expect(scope.refusal('.agents/skills/example/logo.png', 'page')).toBe('ignored');
    expect(scope.refusal('src/index.ts', 'page')).toBeUndefined();
    expect(scope.refusal('Makefile', 'page')).toBeUndefined();
    expect(scope.refusal('assets/logo.png', 'page')).toBe('ignored');
    expect(scope.refusal('diagrams/arch.svg', 'page')).toBe('ignored');
  });

  test('the scope admits assets outside excluded directories and the secret floor', () => {
    mkdirSync(join(folder, 'generated'), { recursive: true });
    writeFileSync(join(folder, '.gitignore'), 'ignored.md\ngenerated/\n');
    const scope = createFolderScope(folder);
    const admits = (lane: Lane, relPath: string) =>
      scope.admits({ lane, relPath: relPath as RelPath });

    expect(admits('asset', 'images/photo.png')).toBe(true);
    expect(admits('asset', 'node_modules/pkg/logo.png')).toBe(false);
    expect(admits('asset', 'generated/chart.png')).toBe(false);
    expect(admits('asset', '.agents/skills/example/logo.png')).toBe(true);
    expect(scope.isSkillFolderFile('.agents/skills/example/scripts/run.sh')).toBe(true);
    expect(scope.isSkillFolderFile('.agents/skills/example/.env')).toBe(false);
    expect(scope.isSkillFolderFile('.agents/skills/missing/scripts/run.sh')).toBe(false);
    expect(admits('asset', 'keys/deck.key')).toBe(false);
    expect(admits('document', 'README.md')).toBe(true);
    expect(admits('document', 'ignored.md')).toBe(false);
    expect(admits('document', 'notes/todo.txt')).toBe(true);
    expect(admits('document', 'generated/todo.txt')).toBe(false);
    expect(admits('document', 'images/photo.png')).toBe(false);
    expect(admits('out-of-scope', 'LICENSE')).toBe(false);
  });

  test('a .key file is admitted only when its bytes on disk are a ZIP container', () => {
    const keynote = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n';
    mkdirSync(join(folder, 'keys'), { recursive: true });
    writeFileSync(join(folder, 'keys/deck.key'), keynote);
    writeFileSync(join(folder, 'keys/server.key'), pem);
    writeFileSync(join(folder, '.agents/skills/example/deck.key'), keynote);
    writeFileSync(join(folder, '.agents/skills/example/server.key'), pem);
    const scope = createFolderScope(folder);
    const admits = (relPath: string) =>
      scope.admits({ lane: 'asset', relPath: relPath as RelPath });

    expect(admits('keys/deck.key')).toBe(true);
    expect(admits('keys/server.key')).toBe(false);
    expect(scope.isSkillFolderFile('.agents/skills/example/deck.key')).toBe(true);
    expect(scope.isSkillFolderFile('.agents/skills/example/server.key')).toBe(false);
    expect(admits('.agents/skills/example/deck.key')).toBe(true);
    expect(admits('.agents/skills/example/server.key')).toBe(false);
  });

  test('the widened secret names never enter the asset scope, inside a skill folder or out', () => {
    const scope = createFolderScope(folder);
    for (const name of [
      '.envrc',
      '.pypirc',
      '.yarnrc.yml',
      'prod.tfvars',
      'terraform.tfstate',
      'kubeconfig',
      '.htpasswd',
      '.config/gh/hosts.yml',
    ]) {
      for (const relPath of [name, `.agents/skills/example/${name}`]) {
        mkdirSync(join(folder, relPath, '..'), { recursive: true });
        writeFileSync(join(folder, relPath), 'TOKEN=abc\n');
        expect(`${relPath}=${scope.isSkillFolderFile(relPath)}`).toBe(`${relPath}=false`);
        expect(`${relPath}=${mayAdmitFile(scope, relPath)}`).toBe(`${relPath}=false`);
      }
    }
    expect(scope.isSkillFolderFile('.agents/skills/example/scripts/run.sh')).toBe(true);
  });

  test("OpenKnowledge's own bundled skill syncs exactly like a user's skill", () => {
    for (const name of ['open-knowledge', 'example']) {
      mkdirSync(join(folder, `.agents/skills/${name}/references`), { recursive: true });
      writeFileSync(
        join(folder, `.agents/skills/${name}/SKILL.md`),
        `---\nname: ${name}\ndescription: A skill\n---\n\n# ${name}\n`,
      );
      writeFileSync(join(folder, `.agents/skills/${name}/references/setup.md`), '# Setup\n');
    }
    const scope = createFolderScope(folder);
    const admits = (lane: Lane, relPath: string) =>
      scope.admits({ lane, relPath: relPath as RelPath });

    expect(admits('document', '.agents/skills/open-knowledge/SKILL.md')).toBe(true);
    expect(admits('document', '.agents/skills/open-knowledge/references/setup.md')).toBe(true);
    for (const [lane, file] of [
      ['document', 'SKILL.md'],
      ['document', 'references/setup.md'],
      ['asset', 'logo.png'],
      ['asset', 'media/diagram.png'],
    ] as const) {
      expect(`${lane} ${file}=${admits(lane, `.agents/skills/open-knowledge/${file}`)}`).toBe(
        `${lane} ${file}=${admits(lane, `.agents/skills/example/${file}`)}`,
      );
    }
  });

  test('an attachment the move kept on this computer stays out of sync, and only that file', () => {
    const scope = createFolderScope(folder, (relPath) => relPath === 'media/private.png');
    const admits = (lane: Lane, relPath: string) =>
      scope.admits({ lane, relPath: relPath as RelPath });

    expect(admits('asset', 'media/private.png')).toBe(false);
    expect(admits('asset', 'media/public.png')).toBe(true);
    expect(admits('document', 'README.md')).toBe(true);
  });

  test('a page the move kept on this computer stays out of sync on either lane, and only that page', () => {
    const scope = createFolderScope(folder, (relPath) => relPath === 'notes/huge.md');
    const admits = (lane: Lane, relPath: string) =>
      scope.admits({ lane, relPath: relPath as RelPath });

    expect(admits('document', 'notes/huge.md')).toBe(false);
    expect(admits('asset', 'notes/huge.md')).toBe(false);
    expect(admits('document', 'notes/small.md')).toBe(true);
  });

  test('the asset scope honours ignore-file patterns for files, not only directories', () => {
    writeFileSync(join(folder, '.gitignore'), 'private.png\n*.pdf\nignored.md\nrenders/*.png\n');
    const scope = createFolderScope(folder);
    const router = scopedRouter(nameRouter, scope);

    expect(
      ['private.png', 'art/cover.pdf', 'renders/out.png', 'renders/keep.jpg', 'public.png'].map(
        (relPath) => router.route(relPath).lane,
      ),
    ).toEqual(['out-of-scope', 'out-of-scope', 'out-of-scope', 'asset', 'asset']);
    expect(mayAdmitFile(scope, 'private.png')).toBe(false);
    expect(mayAdmitFile(scope, 'public.png')).toBe(true);
  });

  test('.gitignore excludes canonically equivalent asset names including mixed spellings', () => {
    writeFileSync(join(folder, '.gitignore'), 'prive\u0301/résumé.png\n');
    const scope = createFolderScope(folder);
    const path = 'privé/résumé.png';

    for (const spelling of [path, path.normalize('NFD'), 'prive\u0301/résumé.png']) {
      expect(scope.admits({ lane: 'asset', relPath: spelling as RelPath }), spelling).toBe(false);
    }
    expect(scope.admits({ lane: 'asset', relPath: 'privé/public.png' as RelPath })).toBe(true);
  });

  test('canonical ignore rules retain nested anchoring and ordinary negation', () => {
    mkdirSync(join(folder, 'privé'), { recursive: true });
    writeFileSync(join(folder, 'privé/.gitignore'), '*.png\n!résumé.png\n');
    const scope = createFolderScope(folder);

    expect(scope.admits({ lane: 'asset', relPath: 'privé/photo.png' as RelPath })).toBe(false);
    expect(scope.admits({ lane: 'asset', relPath: 'privé/résumé.png' as RelPath })).toBe(true);
    expect(scope.admits({ lane: 'asset', relPath: 'prive\u0301/photo.png' as RelPath })).toBe(
      false,
    );
    expect(
      scope.admits({ lane: 'asset', relPath: 'prive\u0301/re\u0301sume\u0301.png' as RelPath }),
    ).toBe(true);
    expect(scope.admits({ lane: 'asset', relPath: 'prive\u0301/résumé.png' as RelPath })).toBe(
      true,
    );
    expect(scope.admits({ lane: 'asset', relPath: 'public/photo.png' as RelPath })).toBe(true);

    const alternateDirectory = join(folder, 'prive\u0301');
    if (existsSync(alternateDirectory)) {
      expect(scope.admits({ lane: 'asset', relPath: 'prive\u0301/photo.png' as RelPath })).toBe(
        false,
      );
    } else {
      mkdirSync(alternateDirectory);
      expect(scope.admits({ lane: 'asset', relPath: 'prive\u0301/photo.png' as RelPath })).toBe(
        true,
      );
    }
  });

  test('canonical ignore rules preserve skill assets and local-only decisions', () => {
    writeFileSync(join(folder, '.gitignore'), '.agents/skills/example/prive\u0301.png\n');
    const scope = createFolderScope(folder, (path) => path.normalize('NFC') === 'privé/local.png');

    expect(
      scope.admits({ lane: 'asset', relPath: '.agents/skills/example/privé.png' as RelPath }),
    ).toBe(false);
    expect(
      scope.admits({ lane: 'asset', relPath: '.agents/skills/example/logo.png' as RelPath }),
    ).toBe(true);
    expect(scope.admits({ lane: 'asset', relPath: 'prive\u0301/local.png' as RelPath })).toBe(
      false,
    );
    expect(scope.admits({ lane: 'asset', relPath: 'privé/public.png' as RelPath })).toBe(true);
  });

  test('case-varied directory requests retain ordinary Unicode negation', () => {
    mkdirSync(join(folder, 'privé'));
    writeFileSync(join(folder, 'privé/.gitignore'), '*.png\n!résumé.png\n');
    const scope = createFolderScope(folder);

    expect(
      scope.admits({ lane: 'asset', relPath: 'PRIVE\u0301/re\u0301sume\u0301.png' as RelPath }),
    ).toBe(true);
  });

  test('non-Latin directory case aliases retain ordinary Unicode negation', () => {
    mkdirSync(join(folder, 'οσ-privé'));
    writeFileSync(join(folder, 'οσ-privé/.gitignore'), '*.png\n!résumé.png\n');
    const scope = createFolderScope(folder);

    expect(
      scope.admits({
        lane: 'asset',
        relPath: 'ΟΣ-PRIVE\u0301/re\u0301sume\u0301.png' as RelPath,
      }),
    ).toBe(true);
  });

  test('nested exclusions apply to documents requested through a case-alias spelling that NFC does not fold', () => {
    const stored = 'secret';
    const alias = 'ſecret';
    mkdirSync(join(folder, stored));
    writeFileSync(join(folder, stored, '.gitignore'), 'keys.md\n');
    writeFileSync(join(folder, stored, 'keys.md'), '# Synthetic keys\n');
    writeFileSync(join(folder, '.gitignore'), `ignored.md\n${alias}/requested-only.md\n`);
    const scope = createFolderScope(folder);
    const originalNative = realpathSync.native;
    const nativeFolder = originalNative(folder);
    const aliasPath = join(nativeFolder, alias);
    const native = vi.spyOn(realpathSync, 'native');
    try {
      native.mockImplementation((path, options) =>
        String(path) === aliasPath ? join(nativeFolder, stored) : originalNative(path, options),
      );
      expect(scope.documentAdmission(`${stored}/keys.md`).kind).toBe('excluded');
      const aliasAdmission = scope.documentAdmission(`${alias}/keys.md`);
      expect(native.mock.calls.some(([path]) => String(path) === aliasPath)).toBe(true);
      expect(scope.documentAdmission(`${alias}/public.md`).kind).toBe('admitted');
      expect(scope.documentAdmission(`${alias}/requested-only.md`).kind).toBe('excluded');
      expect(aliasAdmission.kind).toBe('excluded');
      expect(scope.admits({ lane: 'document', relPath: `${alias}/keys.md` as RelPath })).toBe(
        false,
      );
    } finally {
      native.mockRestore();
    }
  });

  test('a nested folder exclusion stops a case-alias lookup before rule files inside the excluded folder are read', () => {
    const stored = 'secret';
    const alias = 'ſecret';
    mkdirSync(join(folder, stored, 'drafts', '.gitignore'), { recursive: true });
    writeFileSync(join(folder, stored, '.gitignore'), 'drafts/\n');
    const scope = createFolderScope(folder);
    const originalNative = realpathSync.native;
    const nativeFolder = originalNative(folder);
    const aliasPath = join(nativeFolder, alias);
    const native = vi.spyOn(realpathSync, 'native');
    try {
      native.mockImplementation((path, options) =>
        String(path) === aliasPath ? join(nativeFolder, stored) : originalNative(path, options),
      );
      expect(scope.documentAdmission(`${stored}/drafts/note.md`).kind).toBe('excluded');
      const aliasAdmission = scope.documentAdmission(`${alias}/drafts/note.md`);
      expect(native.mock.calls.some(([path]) => String(path) === aliasPath)).toBe(true);
      expect(scope.documentAdmission(`${alias}/note.md`).kind).toBe('admitted');
      expect(aliasAdmission.kind).toBe('excluded');
      expect(
        scope.admits({ lane: 'document', relPath: `${alias}/drafts/note.md` as RelPath }),
      ).toBe(false);
    } finally {
      native.mockRestore();
    }
  });

  const nestedExceptionOutcome = {
    'keys.md': 'admitted',
    'private.md': 'excluded',
    'public.md': 'admitted',
  };

  function writeNestedExceptionPolicy(stored: string): void {
    writeFileSync(join(folder, '.gitignore'), 'keys.md\n');
    mkdirSync(join(folder, stored));
    writeFileSync(join(folder, stored, '.gitignore'), '!keys.md\nprivate.md\n');
    for (const name of Object.keys(nestedExceptionOutcome))
      writeFileSync(join(folder, stored, name), '# Synthetic document\n');
  }

  function nestedExceptionAdmissions(
    scope: ReturnType<typeof createFolderScope>,
    directory: string,
  ): Record<string, string> {
    return Object.fromEntries(
      Object.keys(nestedExceptionOutcome).map((name) => [
        name,
        scope.documentAdmission(`${directory}/${name}`).kind,
      ]),
    );
  }

  test.each([
    { form: 'an NFD request for an NFC-stored folder', stored: 'privé', alias: 'privé' },
    { form: 'an NFC request for an NFD-stored folder', stored: 'privé', alias: 'privé' },
  ])('a nested exception overrides an ancestor exclusion for $form', ({ stored, alias }) => {
    writeNestedExceptionPolicy(stored);
    expect(readdirSync(folder)).toContain(stored);
    expect(readdirSync(folder)).not.toContain(alias);
    const scope = createFolderScope(folder);

    expect({
      stored: nestedExceptionAdmissions(scope, stored),
      alias: nestedExceptionAdmissions(scope, alias),
    }).toEqual({ stored: nestedExceptionOutcome, alias: nestedExceptionOutcome });
  });

  test.each([
    { form: 'a case alias that NFC does not fold', stored: 'secret', alias: 'ſecret' },
    { form: 'a Latin case alias in decomposed form', stored: 'privé', alias: 'PRIVÉ' },
    { form: 'a non-Latin case alias in decomposed form', stored: 'οσ-privé', alias: 'ΟΣ-PRIVÉ' },
  ])('a nested exception overrides an ancestor exclusion for $form', ({ stored, alias }) => {
    writeNestedExceptionPolicy(stored);
    const scope = createFolderScope(folder);
    const originalNative = realpathSync.native;
    const nativeFolder = originalNative(folder);
    const aliasPath = join(nativeFolder, alias);
    const native = vi.spyOn(realpathSync, 'native');
    onTestFinished(() => native.mockRestore());
    native.mockImplementation((path, options) =>
      String(path) === aliasPath ? join(nativeFolder, stored) : originalNative(path, options),
    );

    const admissions = {
      stored: nestedExceptionAdmissions(scope, stored),
      alias: nestedExceptionAdmissions(scope, alias),
    };

    expect(native.mock.calls.some(([path]) => String(path) === aliasPath)).toBe(true);
    expect(admissions).toEqual({ stored: nestedExceptionOutcome, alias: nestedExceptionOutcome });
  });

  test('a root rule naming the stored folder spelling applies to an alias of a folder with its own rules', () => {
    const stored = 'secret';
    const alias = 'ſecret';
    writeFileSync(join(folder, '.gitignore'), `${stored}/keys.md\n`);
    mkdirSync(join(folder, stored));
    writeFileSync(join(folder, stored, '.gitignore'), 'other.md\n');
    writeFileSync(join(folder, stored, 'keys.md'), '# Synthetic document\n');
    const scope = createFolderScope(folder);
    const originalNative = realpathSync.native;
    const nativeFolder = originalNative(folder);
    const aliasPath = join(nativeFolder, alias);
    const native = vi.spyOn(realpathSync, 'native');
    onTestFinished(() => native.mockRestore());
    native.mockImplementation((path, options) =>
      String(path) === aliasPath ? join(nativeFolder, stored) : originalNative(path, options),
    );

    const admissions = {
      stored: scope.documentAdmission(`${stored}/keys.md`).kind,
      alias: scope.documentAdmission(`${alias}/keys.md`).kind,
      aliasOther: scope.documentAdmission(`${alias}/other.md`).kind,
      aliasPublic: scope.documentAdmission(`${alias}/public.md`).kind,
    };

    expect(native.mock.calls.some(([path]) => String(path) === aliasPath)).toBe(true);
    expect(admissions).toEqual({
      stored: 'excluded',
      alias: 'excluded',
      aliasOther: 'excluded',
      aliasPublic: 'admitted',
    });
  });

  test('asset admission checks the stored spelling before accepting a Unicode alias', () => {
    const stored = 'prive\u0301/résumé.png';
    const requested = stored.normalize('NFC');
    mkdirSync(join(folder, 'prive\u0301'));
    writeFileSync(join(folder, stored), 'asset bytes');
    if (!existsSync(join(folder, 'privé'))) {
      symlinkSync('prive\u0301', join(folder, 'privé'), 'dir');
    }
    writeFileSync(join(folder, '.gitignore'), `${stored}\n!${requested}\n`);
    const scope = createFolderScope(folder);

    expect(scope.assetAdmission(requested as RelPath)).toEqual({ kind: 'excluded' });
    expect(scope.assetAdmission('privé/public.png' as RelPath)).toEqual({ kind: 'admitted' });
    const nativeFolder = realpathSync.native(folder);
    const originalNative = realpathSync.native;
    const assetPath = join(nativeFolder, requested);
    let spelling = join(nativeFolder, stored);
    const native = vi.spyOn(realpathSync, 'native');
    try {
      native.mockImplementation((path, options) =>
        String(path) === assetPath ? spelling : originalNative(path, options),
      );
      expect(scope.admits({ lane: 'asset', relPath: requested as RelPath })).toBe(false);
      spelling = join(nativeFolder, requested);
      expect(scope.admits({ lane: 'asset', relPath: requested as RelPath })).toBe(true);
    } finally {
      native.mockRestore();
    }
  });

  test.each(['EACCES', 'EIO'])(
    'asset admission preserves known exclusions when a candidate spelling check fails (%s)',
    (code) => {
      writeFileSync(join(folder, '.gitignore'), 'private.png\n');
      const scope = createFolderScope(folder);
      const nativeFolder = realpathSync.native(folder);
      const publicPath = join(nativeFolder, 'public.png');
      const privatePath = join(nativeFolder, 'private.png');
      const originalNative = realpathSync.native;
      const spellingError = Object.assign(new Error('spelling check unavailable'), { code });
      const notDirectory = Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
      let publicPathResult: 'eacces' | 'enotdir' | 'escape' = 'eacces';
      let privateLeafRealpathAttempted = false;
      const native = vi.spyOn(realpathSync, 'native');
      try {
        native.mockImplementation((path) => {
          const candidate = String(path);
          if (candidate === privatePath) privateLeafRealpathAttempted = true;
          if (candidate !== publicPath) return originalNative(path as string);
          if (publicPathResult === 'eacces') throw spellingError;
          if (publicPathResult === 'enotdir') throw notDirectory;
          return join(nativeFolder, '..', 'private.png');
        });

        expect(scope.admits({ lane: 'asset', relPath: 'public.png' as RelPath })).toBe(true);
        expect(scope.assetAdmission('public.png' as RelPath)).toEqual({
          kind: 'unavailable',
          error: spellingError,
        });
        expect(scope.assetAdmission('private.png' as RelPath)).toEqual({ kind: 'excluded' });
        expect(privateLeafRealpathAttempted).toBe(false);
        expect(mayReadFile(scope, 'private.png')).toBe(false);
        expect(() => mayReadFile(scope, 'public.png')).toThrow(spellingError);

        publicPathResult = 'enotdir';
        expect(scope.assetAdmission('public.png' as RelPath)).toEqual({ kind: 'admitted' });
        publicPathResult = 'escape';
        expect(scope.admits({ lane: 'asset', relPath: 'public.png' as RelPath })).toBe(false);
        expect(scope.assetAdmission('public.png' as RelPath)).toEqual({ kind: 'excluded' });
      } finally {
        native.mockRestore();
      }
      expect(scope.assetAdmission('absent.png' as RelPath)).toEqual({ kind: 'admitted' });
      expect(scope.assetAdmission('private.png' as RelPath)).toEqual({ kind: 'excluded' });
      expect(
        scope.admits({ lane: 'asset', relPath: '.agents/skills/example/logo.png' as RelPath }),
      ).toBe(true);
    },
  );

  test('a looping symlink leaves the spelling check unavailable with its original ELOOP error', () => {
    symlinkSync('loop.png', join(folder, 'loop.png'));
    const scope = createFolderScope(folder);

    expect(scope.assetAdmission('loop.png' as RelPath)).toMatchObject({
      kind: 'unavailable',
      error: { code: 'ELOOP' },
    });
    expect(scope.admits({ lane: 'asset', relPath: 'loop.png' as RelPath })).toBe(true);
    expect(scope.assetAdmission('absent.png' as RelPath)).toEqual({ kind: 'admitted' });
  });

  test('a symlink that resolves to the bound folder itself is admitted like any other path', () => {
    mkdirSync(join(folder, 'sub'));
    symlinkSync('.', join(folder, 'current'));
    symlinkSync('..', join(folder, 'sub/up'));
    const scope = createFolderScope(folder);

    for (const relPath of ['current', 'sub/up']) {
      expect(scope.assetAdmission(relPath as RelPath), relPath).toEqual({ kind: 'admitted' });
      expect(mayAdmitFile(scope, relPath), relPath).toBe(true);
    }
  });

  test('the .openknowledge state the cloud refuses, former folder templates included, stays out of both lanes', () => {
    const scope = createFolderScope(folder);
    const admits = (lane: Lane, relPath: string) =>
      scope.admits({ lane, relPath: relPath as RelPath });

    expect(admits('document', 'blogs/post.md')).toBe(true);
    expect(admits('document', 'blogs/.openknowledge/templates/blog.md')).toBe(false);
    expect(admits('document', '.openknowledge/skills/example/SKILL.md')).toBe(false);
    expect(admits('asset', '.openknowledge/skills/example/logo.png')).toBe(false);
    expect(scope.isSkillFolderFile('.openknowledge/skills/example/logo.png')).toBe(false);
    expect(admits('document', '.agents/skills/example/SKILL.md')).toBe(true);
    expect(mayAdmitFile(scope, '.openknowledge/skills/example/SKILL.md')).toBe(false);
    expect(mayAdmitFile(scope, '.openknowledge/skills/example/logo.png')).toBe(false);
  });

  function writeTree(files: Record<string, string>): void {
    for (const [relPath, content] of Object.entries(files)) {
      mkdirSync(join(folder, relPath, '..'), { recursive: true });
      writeFileSync(join(folder, relPath), content);
    }
  }

  test.each([
    [512 * 1024, 'asset'],
    [512 * 1024 + 1, 'document'],
  ] as const)('folder sync routes a binary skill companion of %i bytes to %s', (size, lane) => {
    const path = '.agents/skills/example/binary.md';
    writeFileSync(join(folder, path), new Uint8Array(size).fill(255));
    const root = realpathSync(folder);
    const router = createFolderRouter(root, createFolderScope(root));

    expect(router.route(path)).toEqual({ lane, relPath: path });
  });

  test('a claimed skill-folder page stays in the document lane once its file is deleted', () => {
    const page = '.agents/skills/example/references/setup.md';
    writeTree({ [page]: '# Setup\n' });
    const root = realpathSync(folder);
    const router = createFolderRouter(root, createFolderScope(root), {
      claimedRoute: (relPath) => (relPath === page ? 'page' : undefined),
    });
    expect(router.route(page).lane).toBe('document');

    unlinkSync(join(root, page));

    expect(router.route(page).lane).toBe('document');
  });

  test('the disk router sends a path its lane refuses out of scope, and the watcher prefilter keeps any lane candidate', () => {
    const scope = createFolderScope(folder);
    const router = scopedRouter(nameRouter, scope);

    expect(router.route('ignored.md')).toEqual({
      lane: 'out-of-scope',
      relPath: 'ignored.md',
      reason: 'ignored',
    });
    expect(router.route('notes/page.md')).toEqual({ lane: 'document', relPath: 'notes/page.md' });
    expect(router.route('images/photo.png')).toEqual({
      lane: 'asset',
      relPath: 'images/photo.png',
    });
    expect(mayAdmitFile(scope, '.env')).toBe(false);
    expect(mayAdmitFile(scope, 'node_modules/pkg/logo.png')).toBe(false);
    expect(mayAdmitFile(scope, 'images/photo.png')).toBe(true);
    expect(mayAdmitFile(scope, 'notes/page.md')).toBe(true);
  });
});

describe('whether a regular file sits at a path', () => {
  test('a missing path or a name too long for the file system means no file and reports nothing, while an unreadable path is reported as a folder failure', () => {
    const folder = mkdtempSync(join(tmpdir(), 'ok-holds-regular-file-'));
    onTestFinished(() => {
      rmSync(folder, { recursive: true, force: true });
    });
    writeFileSync(join(folder, 'page.md'), '# Page\n');
    symlinkSync('loop', join(folder, 'loop'));
    const reported: string[] = [];
    const report = (kind: string, error: unknown) => {
      reported.push(`${kind}:${(error as NodeJS.ErrnoException).code}`);
    };

    expect(holdsRegularFile(folder, 'page.md', report)).toBe(true);
    expect(holdsRegularFile(folder, 'missing/page.md', report)).toBe(false);
    expect(holdsRegularFile(folder, `${'a'.repeat(253)}.md`, report)).toBe(false);
    expect(reported).toEqual([]);

    expect(holdsRegularFile(folder, 'loop/page.md', report)).toBe(false);
    expect(reported).toEqual(['entry:ELOOP']);
  });
});
