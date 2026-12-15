import { describe, expect, test } from 'vitest';
import {
  externalSkillFileLiveDocName,
  isManagedArtifactDocName,
  isReservedCatalogPath,
  isStoredFileSessionName,
  managedArtifactScopeOf,
  parseBrainSkillBundleDoc,
  parseExternalSkillDocName,
  parseGlobalSkillBundleDoc,
  parseManagedArtifactName,
  reservedAppFolderOf,
  resolveSkillBundleWikiTarget,
  STORED_FILE_SESSION_PREFIX,
  skillFileLiveDocName,
  skillLiveDocName,
  storedFilePathOfSession,
} from './cc1.ts';

describe('parseManagedArtifactName — skill name/rel split (per-file editability)', () => {
  test('bare skill doc → rel is null (back-compat, unchanged)', () => {
    expect(parseManagedArtifactName('__skill__/global/demo')).toEqual({
      kind: 'skill',
      scope: 'global',
      name: 'demo',
      rel: null,
      host: null,
    });
    expect(parseManagedArtifactName('__skill__/project/demo')).toEqual({
      kind: 'skill',
      scope: 'project',
      name: 'demo',
      rel: null,
      host: null,
    });
  });

  test('per-file skill doc → name is the first segment, rel is the remainder', () => {
    expect(parseManagedArtifactName('__skill__/global/demo/references/patterns')).toEqual({
      kind: 'skill',
      scope: 'global',
      name: 'demo',
      rel: 'references/patterns',
      host: null,
    });
    expect(parseManagedArtifactName('__skill__/global/demo/references/sub/deep')).toEqual({
      kind: 'skill',
      scope: 'global',
      name: 'demo',
      rel: 'references/sub/deep',
      host: null,
    });
  });

  test('skillFileLiveDocName round-trips through parseManagedArtifactName (global)', () => {
    const doc = skillFileLiveDocName('global', 'demo', 'references/patterns.md');
    expect(doc).toBe('__skill__/global/demo/references/patterns.md');
    expect(parseManagedArtifactName(doc)).toEqual({
      kind: 'skill',
      scope: 'global',
      name: 'demo',
      rel: 'references/patterns.md',
      host: null,
    });
  });

  test('a global or external skill file room names the file with its own extension', () => {
    expect(skillFileLiveDocName('global', 'demo', 'references/deck.mdx', 'codex')).toBe(
      '__skill__/global/demo@codex/references/deck.mdx',
    );
    expect(externalSkillFileLiveDocName('demo', 'references/deck.mdx')).toBe(
      '__extskill__/demo/references/deck.mdx',
    );
    expect(parseExternalSkillDocName('__extskill__/demo/references/deck.mdx')).toEqual({
      name: 'demo',
      rel: 'references/deck.mdx',
    });
  });

  test('skillFileLiveDocName(project) is a content doc, not a managed-artifact name', () => {
    expect(skillFileLiveDocName('project', 'demo', 'references/patterns.md')).toBe(
      '.openknowledge/skills/demo/references/patterns.md',
    );
    expect(skillLiveDocName('global', 'demo')).toBe('__skill__/global/demo');
  });
});

describe('parseManagedArtifactName — __template__ tombstone', () => {
  test('returns null for a synthetic template name (no live artifact resolves)', () => {
    expect(parseManagedArtifactName('__template__/note')).toBeNull();
    expect(parseManagedArtifactName('__template__/docs/note')).toBeNull();
    expect(parseManagedArtifactName('__template__/docs/guides/note')).toBeNull();
  });

  test('but the prefix still classifies as a managed-artifact name (tombstone)', () => {
    expect(isManagedArtifactDocName('__template__/note')).toBe(true);
    expect(isManagedArtifactDocName('__template__/docs/note')).toBe(true);
  });

  test('a template content name is NOT a managed-artifact name', () => {
    expect(parseManagedArtifactName('docs/.openknowledge/templates/note')).toBeNull();
    expect(isManagedArtifactDocName('docs/.openknowledge/templates/note')).toBe(false);
  });
});

describe('resolveSkillBundleWikiTarget', () => {
  const skill = '.openknowledge/skills/demo/SKILL.md';

  test('resolves a references/ wiki-target to the sibling bundle ref', () => {
    expect(resolveSkillBundleWikiTarget('references/notes', skill)).toBe(
      '.openknowledge/skills/demo/references/notes',
    );
    expect(resolveSkillBundleWikiTarget('references/sub/deep', skill)).toBe(
      '.openknowledge/skills/demo/references/sub/deep',
    );
  });

  test('keeps the link text of a project skill target, extension and all', () => {
    expect(resolveSkillBundleWikiTarget('references/notes.md', skill)).toBe(
      '.openknowledge/skills/demo/references/notes.md',
    );
    expect(resolveSkillBundleWikiTarget('references/notes.MDX', skill)).toBe(
      '.openknowledge/skills/demo/references/notes.MDX',
    );
  });

  test('keeps the link text of a global or external skill target, extension and all', () => {
    expect(resolveSkillBundleWikiTarget('references/notes.mdx', '__skill__/global/demo')).toBe(
      '__skill__/global/demo/references/notes.mdx',
    );
    expect(
      resolveSkillBundleWikiTarget('references/notes.md', '__extskill__/demo/references/a.md'),
    ).toBe('__extskill__/demo/references/notes.md');
  });

  test('resolves a scripts/ wiki-target too', () => {
    expect(resolveSkillBundleWikiTarget('scripts/run', skill)).toBe(
      '.openknowledge/skills/demo/scripts/run',
    );
  });

  test('resolves from a REFERENCE doc, an IN-PLACE bundle, a GLOBAL artifact, and an extskill', () => {
    expect(
      resolveSkillBundleWikiTarget(
        'references/sibling',
        '.openknowledge/skills/demo/references/notes.md',
      ),
    ).toBe('.openknowledge/skills/demo/references/sibling');
    expect(
      resolveSkillBundleWikiTarget('references/notes', '.agents/skills/demo/references/deep/x.md'),
    ).toBe('.agents/skills/demo/references/notes');
    expect(resolveSkillBundleWikiTarget('scripts/run', '__skill__/global/demo')).toBe(
      '__skill__/global/demo/scripts/run',
    );
    expect(
      resolveSkillBundleWikiTarget('references/notes', '__skill__/global/demo/references/other'),
    ).toBe('__skill__/global/demo/references/notes');
    expect(resolveSkillBundleWikiTarget('references/notes', '__extskill__/demo')).toBe(
      '__extskill__/demo/references/notes',
    );
    expect(
      resolveSkillBundleWikiTarget('references/notes', '__extskill__/demo/references/other'),
    ).toBe('__extskill__/demo/references/notes');
  });

  test('leaves bare names and non-bundle targets to KB-wide resolution', () => {
    expect(resolveSkillBundleWikiTarget('notes', skill)).toBeNull();
    expect(resolveSkillBundleWikiTarget('docs/intro', skill)).toBeNull();
    expect(resolveSkillBundleWikiTarget('references', skill)).toBeNull();
    expect(resolveSkillBundleWikiTarget('references/', skill)).toBeNull();
  });

  test('refuses traversal that would escape the skill dir', () => {
    expect(resolveSkillBundleWikiTarget('references/../../escape', skill)).toBeNull();
  });

  test('returns null when the source is not a bundle doc at all', () => {
    expect(resolveSkillBundleWikiTarget('references/notes', 'notes/index')).toBeNull();
    expect(resolveSkillBundleWikiTarget('references/notes', 'docs/guide')).toBeNull();
    expect(resolveSkillBundleWikiTarget('references/notes', '__template__/x/y')).toBeNull();
  });

  test('resolves for an IN-PLACE editor-dir skill too (.claude/.codex/.github/skills)', () => {
    expect(resolveSkillBundleWikiTarget('references/notes', '.claude/skills/demo/SKILL.md')).toBe(
      '.claude/skills/demo/references/notes',
    );
    expect(resolveSkillBundleWikiTarget('references/x', '.codex/skills/demo/SKILL.md')).toBe(
      '.codex/skills/demo/references/x',
    );
    expect(resolveSkillBundleWikiTarget('references/y', '.github/skills/demo/SKILL.md')).toBe(
      '.github/skills/demo/references/y',
    );
  });
});

describe('parseBrainSkillBundleDoc', () => {
  test('parses a project SKILL doc', () => {
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/SKILL.md')).toEqual({
      name: 'demo',
      kind: 'skill',
      rel: null,
    });
  });

  test('parses a project reference doc (flat and nested)', () => {
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/references/notes.md')).toEqual({
      name: 'demo',
      kind: 'reference',
      rel: 'notes.md',
    });
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/references/sub/deep.md')).toEqual({
      name: 'demo',
      kind: 'reference',
      rel: 'sub/deep.md',
    });
  });

  test('parses an IN-PLACE editor-dir skill (SKILL + references), same shape as .openknowledge/skills', () => {
    expect(parseBrainSkillBundleDoc('.claude/skills/demo/SKILL.md')).toEqual({
      name: 'demo',
      kind: 'skill',
      rel: null,
    });
    expect(parseBrainSkillBundleDoc('.codex/skills/demo/references/notes.md')).toEqual({
      name: 'demo',
      kind: 'reference',
      rel: 'notes.md',
    });
    expect(parseBrainSkillBundleDoc('.claude/skills/demo/scripts/run')).toBeNull();
  });

  test('rejects non-bundle docs, scripts, global skills, and the bare skill dir', () => {
    expect(parseBrainSkillBundleDoc('notes/index')).toBeNull();
    expect(parseBrainSkillBundleDoc('notes/references/x')).toBeNull();
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/scripts/run')).toBeNull();
    expect(parseBrainSkillBundleDoc('__skill__/global/demo')).toBeNull();
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo')).toBeNull();
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/references')).toBeNull();
    expect(parseBrainSkillBundleDoc('.openknowledge/skills/demo/references/')).toBeNull();
  });
});

describe('parseGlobalSkillBundleDoc', () => {
  test('parses a global SKILL doc', () => {
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo')).toEqual({
      name: 'demo',
      kind: 'skill',
      rel: null,
      host: null,
    });
  });

  test('parses a global reference doc (flat and nested)', () => {
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo/references/notes')).toEqual({
      name: 'demo',
      kind: 'reference',
      rel: 'notes',
      host: null,
    });
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo/references/sub/deep')).toEqual({
      name: 'demo',
      kind: 'reference',
      rel: 'sub/deep',
      host: null,
    });
  });

  test('rejects project bundle docs, scripts, the bare dir, and other scopes', () => {
    expect(parseGlobalSkillBundleDoc('.openknowledge/skills/demo/SKILL.md')).toBeNull();
    expect(parseGlobalSkillBundleDoc('.openknowledge/skills/demo/references/notes')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo/scripts/run')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo/references')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__skill__/global/demo/references/')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__skill__/project/demo')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__skill__/project/demo/references/notes')).toBeNull();
    expect(parseGlobalSkillBundleDoc('__template__/notes/daily')).toBeNull();
    expect(parseGlobalSkillBundleDoc('notes/index')).toBeNull();
  });
});

describe('stored-file session names', () => {
  test.each(['src/a.ts', 'Makefile', 'café.txt', 'a/b/c.json', '__file__/inner.ts'])(
    '%s round-trips through its session name',
    (path) => {
      const name = `${STORED_FILE_SESSION_PREFIX}${path}`;

      expect(isStoredFileSessionName(name)).toBe(true);
      expect(storedFilePathOfSession(name)).toBe(path);
    },
  );

  test.each(['src/a.ts', 'config.json', 'notes/__file__/a', '__file__', '__files__/a.ts'])(
    'the page or file name %s is not a session name',
    (name) => {
      expect(isStoredFileSessionName(name)).toBe(false);
      expect(storedFilePathOfSession(name)).toBeUndefined();
    },
  );

  test('a bare prefix names no file', () => {
    expect(storedFilePathOfSession('__file__/')).toBeUndefined();
  });

  test('no page, file or folder can take a session name, so the two namespaces never meet', () => {
    expect(isReservedCatalogPath('__file__')).toBe(true);
    expect(isReservedCatalogPath('__file__/notes')).toBe(true);
    expect(isReservedCatalogPath('__file__/src/a.ts')).toBe(true);
    expect(isReservedCatalogPath('notes/__file__/a')).toBe(false);
    expect(isReservedCatalogPath('__files__/a')).toBe(false);
  });
});

describe('reservedAppFolderOf', () => {
  test('a path under a root folder the app reserves names that folder', () => {
    expect(reservedAppFolderOf('__file__/x.txt')).toBe('__file__/');
    expect(reservedAppFolderOf('__file__/deep/y.png')).toBe('__file__/');
    expect(reservedAppFolderOf('__skill__/notes')).toBe('__skill__/');
  });

  test('the same folder name below the root, or a reserved path that is no folder, names none', () => {
    expect(reservedAppFolderOf('docs/__file__/x.txt')).toBeUndefined();
    expect(reservedAppFolderOf('__files__/x.txt')).toBeUndefined();
    expect(reservedAppFolderOf('__system__')).toBeUndefined();
    expect(reservedAppFolderOf('.ok/config.yml')).toBeUndefined();
  });
});

describe('the reserved catalog paths', () => {
  test('a spelling a host file system resolves to .git is reserved like .git itself', () => {
    expect(isReservedCatalogPath('GIT~1/config')).toBe(true);
  });

  test.each([
    '.git::$INDEX_ALLOCATION/hooks/pre-commit',
    '.OK./config.yml',
    '.open-know\u200cledge/config.yml',
  ])('%s, which a host file system resolves to reserved project state, is reserved', (path) => {
    expect(isReservedCatalogPath(path)).toBe(true);
  });
});

test('a skill level other than global, including one this build does not know, is stored at the brain level', () => {
  expect(['brain', 'project', 'global', 'workspace'].map(managedArtifactScopeOf)).toEqual([
    'project',
    'project',
    'global',
    'project',
  ]);
});
