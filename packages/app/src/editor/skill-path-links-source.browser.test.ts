import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { hashFromSkillFile } from '@/lib/doc-hash';
import { emitSkillsChanged } from '@/lib/documents-events';
import { getSkillNameSnapshot } from '@/lib/skill-name-set';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { __resetPageListCacheForTests } from './page-list-cache';
import { createSkillPathLinksSourceExtension } from './skill-path-links-source';

const SKILL_DOC = '.claude/skills/foo/SKILL';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: (operation: string) => fetch(`brain:${operation}`),
}));

let view: EditorView | null = null;
let startHref = '';

beforeEach(() => {
  startHref = window.location.href;
});

afterEach(() => {
  view?.destroy();
  view = null;
  document.body.replaceChildren();
  window.history.replaceState(null, '', startHref);
});

function mountSource(doc: string): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [GFM] }),
        createSkillPathLinksSourceExtension(SKILL_DOC),
      ],
    }),
  });
  return view;
}

async function seedTriageSkill(): Promise<void> {
  const beneath = globalThis.fetch;
  serveDeviceSkills();
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      Response.json({
        skills: [
          {
            name: 'triage',
            scope: 'project',
            path: '.claude/skills/triage/SKILL.md',
            installed: true,
            hosts: ['claude'],
          },
        ],
        truncated: false,
      }),
    ),
  );
  onTestFinished(() => {
    vi.stubGlobal('fetch', beneath);
  });
  getSkillNameSnapshot();
  emitSkillsChanged();
  await vi.waitFor(() => expect(getSkillNameSnapshot()?.has('triage')).toBe(true));
}

describe('A skill name link in a skill document in source mode', () => {
  test.each([
    { view: 'Studio', studio: true, hash: '#/__skills__/.claude/skills/triage/SKILL' },
    { view: 'plain', studio: false, hash: '#/.claude/skills/triage/SKILL.md' },
  ])(
    'followed from the $view view opens the named skill in the same view',
    async ({ studio, hash }) => {
      await seedTriageSkill();
      publishListedDocuments({ '.claude/skills/triage/SKILL': '.claude/skills/triage/SKILL.md' });
      onTestFinished(() => __resetPageListCacheForTests());
      publishStudioDocNames(new Set(studio ? [SKILL_DOC] : []));
      onTestFinished(() => publishStudioDocNames(new Set()));
      const mounted = mountSource('Hand off to /triage when stuck');

      const ref = mounted.contentDOM.querySelector<HTMLElement>('[data-skill-ref="triage"]');
      if (ref === null) throw new Error('the skill name is not linked');
      await userEvent.click(ref);

      expect(window.location.hash).toBe(hash);
    },
  );

  test('a script path opens the skill file viewer', async () => {
    const mounted = mountSource('Run `scripts/run.sh` first');

    const span = mounted.contentDOM.querySelector<HTMLElement>(
      '.cm-skill-path-link[data-skill-path="scripts/run.sh"]',
    );
    if (span === null) throw new Error('the script path is not linked');
    await userEvent.click(span);

    expect(window.location.hash).toBe(
      hashFromSkillFile({ scope: 'project', name: 'foo', path: 'scripts/run.sh' }),
    );
  });
});
