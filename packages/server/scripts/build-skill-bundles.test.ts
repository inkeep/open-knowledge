import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { isCloudWrittenSkillMd, SKILL_NAME_REGEX } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { BUNDLE_SKILL_NAME } from '../src/skill-bundles.ts';
import {
  AGENT_PLUGIN_BUNDLE_IDS,
  BUNDLE_IDS,
  buildAgentPluginArtifact,
  buildSkillBundles,
  checkSharedContentByteEquality,
  composeSkill,
  defaultPaths,
  type SkillBundlePaths,
} from './build-skill-bundles.ts';

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const p = cleanup.pop();
    if (p) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  }
});

function fixture(opts: {
  discovery: string;
  writeSkill: string;
  shared?: Record<string, string>;
  references?: Record<string, string>;
}): SkillBundlePaths {
  const root = mkdtempSync(join(tmpdir(), 'ok-skill-compose-'));
  cleanup.push(root);
  const skillsDir = join(root, 'skills');
  for (const bundle of BUNDLE_IDS) mkdirSync(join(skillsDir, bundle), { recursive: true });
  mkdirSync(join(skillsDir, '_shared'), { recursive: true });
  for (const bundle of BUNDLE_IDS) {
    writeFileSync(join(skillsDir, bundle, 'SKILL.md'), `# ${bundle}\n`);
  }
  writeFileSync(join(skillsDir, 'discovery', 'SKILL.md'), opts.discovery);
  writeFileSync(join(skillsDir, 'write-skill', 'SKILL.md'), opts.writeSkill);
  for (const [name, body] of Object.entries(opts.shared ?? {})) {
    writeFileSync(join(skillsDir, '_shared', name), body);
  }
  for (const [rel, body] of Object.entries(opts.references ?? {})) {
    const dest = join(skillsDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body);
  }
  return { skillsDir, distDir: join(root, 'dist', 'assets', 'skills') };
}

const FRONTMATTER_NAME = /^name:[ \t]*(\S+)[ \t]*$/m;

function collectBundledSkills(): Array<{ name: string; dir: string }> {
  const { skillsDir } = defaultPaths();
  const skills: Array<{ name: string; dir: string }> = [];
  for (const bundle of BUNDLE_IDS) {
    const dir = join(skillsDir, bundle);
    const md = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
    skills.push({ name: FRONTMATTER_NAME.exec(md)?.[1] ?? '', dir });
  }
  return skills;
}

describe('composeSkill', () => {
  test('text with no placeholders passes through unchanged', () => {
    const { composed, placeholders } = composeSkill('# Title\n\nbody.\n', () => 'X');
    expect(composed).toBe('# Title\n\nbody.\n');
    expect(placeholders).toEqual([]);
  });

  test('resolves a single placeholder', () => {
    const { composed, placeholders } = composeSkill(
      'before {{> _shared/snip.md }} after',
      (name) => (name === 'snip.md' ? 'SNIPPET' : '??'),
    );
    expect(composed).toBe('before SNIPPET after');
    expect(placeholders).toEqual(['snip.md']);
  });

  test('resolves multiple distinct placeholders and dedupes the name list', () => {
    const { composed, placeholders } = composeSkill(
      '{{> _shared/a.md }} / {{> _shared/b.md }} / {{> _shared/a.md }}',
      (name) => name.toUpperCase(),
    );
    expect(composed).toBe('A.MD / B.MD / A.MD');
    expect(placeholders).toEqual(['a.md', 'b.md']);
  });

  test('tolerates extra whitespace inside the placeholder', () => {
    const { composed } = composeSkill('{{>_shared/x.md}}|{{>   _shared/x.md   }}', () => 'Y');
    expect(composed).toBe('Y|Y');
  });
});

describe('buildSkillBundles', () => {
  test('composes EVERY canonical bundle into dist/<bundle>/SKILL.md and resolves placeholders', () => {
    const paths = fixture({
      discovery: 'discovery: {{> _shared/intro.md }}\n',
      writeSkill: 'write-skill: {{> _shared/intro.md }}\n',
      shared: { 'intro.md': 'SHARED-INTRO' },
    });
    const built = buildSkillBundles(paths);
    // Every id in the single-sourced BUNDLE_IDS is composed — this is the guard
    // that caught write-skill being silently omitted from the dist build.
    expect(built.map((b) => b.bundle).sort()).toEqual([...BUNDLE_IDS].sort());
    for (const id of ['discovery', 'write-skill'] as const) {
      const b = built.find((x) => x.bundle === id);
      expect(b && existsSync(b.outputPath)).toBe(true);
      const text = readFileSync(b?.outputPath ?? '', 'utf-8');
      expect(text).toContain('SHARED-INTRO');
      expect(text).not.toContain('{{>');
      expect(b?.placeholders).toEqual(['intro.md']);
    }
  });

  test('copies a bundle’s references/ into dist so the complete bundle ships (H1)', () => {
    // Regression guard: the composer used to write only SKILL.md, so a bundle's
    // references/ never reached published / desktop builds (resolveBundledSkillDir
    // prefers dist). The full-dir copy must carry them.
    const paths = fixture({
      discovery: '# d\n',
      writeSkill: '# w\n',
      references: { 'write-skill/references/setup.md': 'SETUP-DOC' },
    });
    buildSkillBundles(paths);
    const ref = join(paths.distDir, 'write-skill', 'references', 'setup.md');
    expect(existsSync(ref)).toBe(true);
    expect(readFileSync(ref, 'utf-8')).toBe('SETUP-DOC');
  });

  test('identity transform when no placeholders are used (v1 case)', () => {
    const paths = fixture({ discovery: '# d\n', writeSkill: '# w\n' });
    const built = buildSkillBundles(paths);
    const discovery = built.find((b) => b.bundle === 'discovery');
    expect(discovery?.placeholders).toEqual([]);
    expect(readFileSync(discovery?.outputPath ?? '', 'utf-8')).toBe('# d\n');
  });

  test('throws when a referenced _shared file is absent', () => {
    const paths = fixture({
      discovery: '{{> _shared/missing.md }}',
      writeSkill: '# w\n',
    });
    expect(() => buildSkillBundles(paths)).toThrow(/missing\.md/);
  });
});

test('server and plugin bundles retain runtime documents and omit editing files', () => {
  const privateFile = ['secret', 'private', 'md'].join('.');
  const guide = ['foo', 'private-guide', 'md'].join('.');
  const paths = fixture({
    discovery: '# discovery\n',
    writeSkill: '# authoring\n',
    references: {
      'discovery/_changelog.md': 'history',
      'write-skill/_changelog.md': 'history',
      'write-skill/_changelog-guide.md': 'PUBLIC',
      [`write-skill/references/${privateFile}`]: 'draft',
      'write-skill/references/pressure-testing.md': 'PRESSURE',
      'write-skill/references/description-optimization.md': 'DESCRIPTION',
      [`write-skill/references/${guide}`]: 'GUIDE',
    },
  });
  buildSkillBundles(paths);
  const plugin = join(buildAgentPluginArtifact(paths), 'skills');
  for (const [discovery, authoring] of [
    [join(paths.distDir, 'discovery'), join(paths.distDir, 'write-skill')],
    [join(plugin, 'openknowledge'), join(plugin, 'openknowledge-write-skill')],
  ]) {
    expect(readFileSync(join(discovery, 'SKILL.md'), 'utf8')).toBe('# discovery\n');
    expect(readFileSync(join(authoring, 'SKILL.md'), 'utf8')).toBe('# authoring\n');
    expect(readFileSync(join(authoring, '_changelog-guide.md'), 'utf8')).toBe('PUBLIC');
    const refs = join(authoring, 'references');
    expect(readFileSync(join(refs, 'pressure-testing.md'), 'utf8')).toBe('PRESSURE');
    expect(readFileSync(join(refs, 'description-optimization.md'), 'utf8')).toBe('DESCRIPTION');
    expect(readFileSync(join(refs, guide), 'utf8')).toBe('GUIDE');
    expect(existsSync(join(discovery, '_changelog.md'))).toBe(false);
    expect(existsSync(join(authoring, '_changelog.md'))).toBe(false);
    expect(existsSync(join(refs, privateFile))).toBe(false);
  }
});

describe('buildAgentPluginArtifact', () => {
  test('the published artifact carries composed SKILL.md bytes, not the raw source', () => {
    const paths = fixture({
      discovery: 'discovery: {{> _shared/intro.md }}\n',
      writeSkill: 'write-skill: {{> _shared/intro.md }}\n',
      shared: { 'intro.md': 'SHARED-INTRO' },
    });
    const outRoot = buildAgentPluginArtifact(paths);
    const skillMd = join(outRoot, 'skills', BUNDLE_SKILL_NAME.discovery, 'SKILL.md');
    expect(readFileSync(skillMd, 'utf-8')).toBe('discovery: SHARED-INTRO\n');
  });

  test('the openknowledge skill it ships is the per-computer discovery skill', () => {
    const paths = fixture({ discovery: '# discovery\n', writeSkill: '# write-skill\n' });
    const outRoot = buildAgentPluginArtifact(paths);
    expect(readdirSync(join(outRoot, 'skills')).sort()).toEqual([
      'openknowledge',
      'openknowledge-write-skill',
    ]);
    expect(readFileSync(join(outRoot, 'skills', 'openknowledge', 'SKILL.md'), 'utf-8')).toBe(
      '# discovery\n',
    );
  });
});

describe('checkSharedContentByteEquality', () => {
  test('passes when placeholders resolve to byte-identical shared content', () => {
    const paths = fixture({
      discovery: 'd {{> _shared/s.md }}',
      writeSkill: 'w {{> _shared/s.md }}',
      shared: { 's.md': 'EXACT-BYTES' },
    });
    const result = checkSharedContentByteEquality(paths);
    expect(result).toEqual({ ok: true, violations: [] });
  });

  test('passes trivially when no bundle references a placeholder', () => {
    const paths = fixture({ discovery: '# d\n', writeSkill: '# w\n' });
    expect(checkSharedContentByteEquality(paths).ok).toBe(true);
  });

  test('flags a missing _shared file as a violation', () => {
    const paths = fixture({
      discovery: '{{> _shared/gone.md }}',
      writeSkill: '# w\n',
    });
    const result = checkSharedContentByteEquality(paths);
    expect(result.ok).toBe(false);
    expect(result.violations.join('\n')).toContain('gone.md');
  });
});

describe('repo assets — the Agent Plugins skill text', () => {
  function builtRepoAssets() {
    const root = mkdtempSync(join(tmpdir(), 'ok-agent-plugin-text-'));
    cleanup.push(root);
    const paths = { skillsDir: defaultPaths().skillsDir, distDir: join(root, 'skills') };
    buildSkillBundles(paths);
    return {
      appSkill: join(paths.distDir, 'discovery', 'SKILL.md'),
      plugin: buildAgentPluginArtifact(paths),
    };
  }

  test('the plugin skill names Stable, carries no Cloud stamp, and the app bundle keeps its own', async () => {
    const { appSkill, plugin } = builtRepoAssets();
    const text = readFileSync(join(plugin, 'skills', 'openknowledge', 'SKILL.md'), 'utf-8');
    expect(text).toContain('Use the `openknowledge` command.');
    expect(text).toContain('in the OpenKnowledge app under Settings');
    expect(text).not.toContain('openknowledge-cloud');
    expect(text).not.toContain('open-knowledge');
    expect(text).not.toContain('OpenKnowledge Cloud app');
    expect(await isCloudWrittenSkillMd(text)).toBe(false);
    expect(await isCloudWrittenSkillMd(readFileSync(appSkill, 'utf-8'))).toBe(true);
  });
});

describe('repo assets — shipped skill names (mirror gate)', () => {
  test('every bundled skill has a valid name, and the skills the agent plugin ships have unique names', () => {
    const skills = collectBundledSkills();
    for (const { name, dir } of skills) {
      expect(name, `frontmatter name missing or invalid in ${dir}`).toMatch(SKILL_NAME_REGEX);
      expect(name.length, `name too long in ${dir}`).toBeLessThanOrEqual(64);
    }
    const shipped = new Set(
      AGENT_PLUGIN_BUNDLE_IDS.map((bundle) => join(defaultPaths().skillsDir, bundle)),
    );
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const { name } of skills.filter(({ dir }) => shipped.has(dir))) {
      if (seen.has(name)) duplicates.push(name);
      seen.add(name);
    }
    expect(duplicates).toEqual([]);
  });

  test('every bundled skill declares its name in frontmatter', () => {
    for (const { name, dir } of collectBundledSkills()) {
      const md = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
      const declared = /^name:[ \t]*(\S+)[ \t]*$/m.exec(md)?.[1];
      expect(declared, `${dir} must declare frontmatter name:`).toBe(name);
    }
  });
});

describe('repo assets — the source-fallback tripwire', () => {
  test('no composed SKILL.md references a shared include while readers can still fall back to source', () => {
    const { skillsDir } = defaultPaths();
    const referencing = collectBundledSkills()
      .map(({ dir }) => join(dir, 'SKILL.md'))
      .filter((file) => /\{\{>\s*_shared\//.test(readFileSync(file, 'utf-8')))
      .map((file) => relative(skillsDir, file));
    expect(
      referencing,
      'resolveBundledSkillDir reads the uncomposed assets/skills/<which> whenever it runs from source, and from a build it probes dist/assets/skills/<which> before falling through to that same uncomposed source (bundledSkillCandidates, build-skill-zip.ts); the public skills mirror also publishes source directly. So those readers can receive SOURCE bytes. That is harmless only while composition is an identity transform. The first SKILL.md to reference a shared include makes those readers serve an unresolved placeholder, silently, and no other check in this repo reds on it. This test pins that condition; retire it by making every reader unable to serve uncomposed bytes, not by deleting it.',
    ).toEqual([]);
  });
});
