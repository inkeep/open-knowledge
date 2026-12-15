import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { registryWriteAdvisoryTargets } from '../../../write-advisory-links.ts';
import { brainDocumentAdvisor } from './advise.ts';

const SOURCE = [
  '# Rhône',
  '',
  'See [Missing](missing.md).',
  '',
  '```mermaid',
  'graph TD',
  '  A --> ',
  '  B -->> -->',
  '```',
  '',
].join('\n');

const REGISTRY = {
  admittedNames: async () => [storedDocumentPath('wine/rhone.md')],
  folderGraph: () => [],
};

test('an exec write is advised on diagrams and broken links', async () => {
  const advise = brainDocumentAdvisor(REGISTRY, () => registryWriteAdvisoryTargets(REGISTRY));
  const advisories = await advise(storedDocumentPath('wine/rhone.md'), SOURCE);
  const kinds = new Set(advisories.warnings.map((warning) => warning.kind));
  expect(kinds).toContain('mermaid_parse_error');
  expect(advisories.brokenLinks.map((link) => link.href)).toEqual(['missing.md']);
});

test('a clean document gets no advisories', async () => {
  const advise = brainDocumentAdvisor(REGISTRY, () => registryWriteAdvisoryTargets(REGISTRY));
  const advisories = await advise(
    storedDocumentPath('wine/rhone.md'),
    '---\ntype: note\n---\n\n# Rhône\n\nSyrah and Grenache.\n',
  );
  expect(advisories).toEqual({ brokenLinks: [], warnings: [] });
});

test('an advisor with wiki-asset resolvers reports broken wiki embeds', async () => {
  const advise = brainDocumentAdvisor(REGISTRY, () => ({
    ...registryWriteAdvisoryTargets(REGISTRY),
    resolveWikiFile: () => undefined,
    resolveFileByBasename: (basename: string) =>
      basename === 'pic.png' ? 'media/pic.png' : undefined,
  }));
  const advisories = await advise(
    storedDocumentPath('wine/rhone.md'),
    'Embeds: ![[typo.png]] and ![[pic.png]]\n',
  );
  expect(advisories.brokenLinks.map((link) => link.href)).toEqual(['typo.png']);
});
