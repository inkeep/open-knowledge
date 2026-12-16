import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

function section(file: URL, heading: string) {
  const sections = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split(/^## /m);
  const matches = sections.filter((part) => part.startsWith(`${heading}\n`));
  expect(matches, heading).toHaveLength(1);
  return matches[0].slice(heading.length).trim();
}

test('the agent guide and discovery skill give the same advice on writing pages for people', () => {
  const guide = section(
    new URL('../../content/ai-tools/agent-guide.mdx', import.meta.url),
    'Write pages for people',
  );
  const skill = section(
    new URL('../../../packages/server/assets/skills/discovery/SKILL.md', import.meta.url),
    'Pages for people',
  );
  const examples = 'a ` ```mermaid ` diagram, or an HTML chart in a ` ```html preview ` block';
  expect(skill.split(examples)).toHaveLength(2);
  expect(guide).toBe(
    skill.replace(examples, 'a Mermaid diagram, or an HTML chart in an HTML preview block'),
  );
});
