import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { hashFromSkillFile } from '@/lib/doc-hash';
import { emitSkillsChanged } from '@/lib/documents-events';
import { getSkillNameSnapshot } from '@/lib/skill-name-set';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { mountLightEditor } from '../editor-rig.test-helper.ts';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { SkillPathLinks } from './skill-path-links.ts';

const SKILL_DOC = '.claude/skills/foo/SKILL';

const brain = vi.hoisted(() => ({ readSkills: async (): Promise<Response> => new Response() }));

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainSkills: (operation: string) =>
    operation === 'list' ? brain.readSkills() : fetch(`/brain/${operation}`),
}));

let editor: Editor | null = null;
let startHref = '';

beforeEach(() => {
  startHref = window.location.href;
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  window.history.replaceState(null, '', startHref);
});

function codeSpan(text: string): HTMLElement {
  const span = [...document.querySelectorAll<HTMLElement>('.ProseMirror code')].find(
    (el) => el.textContent === text,
  );
  if (span === undefined) throw new Error(`no code span ${text}`);
  return span;
}

function linkedPaths(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.ProseMirror .ok-skill-path-link')].map(
    (el) => el.dataset.skillPath ?? '',
  );
}

function emptySkillList(): Response {
  return Response.json({ skills: [], truncated: false });
}

function stubSkillLists(readBrainSkills: () => Promise<Response>): void {
  const beneath = globalThis.fetch;
  brain.readSkills = readBrainSkills;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname !== '/api/skills') return beneath(input, init);
    return Promise.resolve(emptySkillList());
  });
  onTestFinished(() => vi.stubGlobal('fetch', beneath));
}

describe('SkillPathLinks on the Cloud web app', () => {
  test('a script path opens the skill file viewer and an editable reference opens its doc', async () => {
    const marker = markPageAsCloudWeb();
    onTestFinished(() => marker.remove());
    stubSkillLists(async () => emptySkillList());
    const mounted = mountLightEditor({
      content: '<p><code>scripts/run.sh</code> then <code>references/guide.md</code></p>',
      extensions: [SkillPathLinks.configure({ docName: SKILL_DOC })],
    });
    editor = mounted;

    expect(linkedPaths()).toEqual(['scripts/run.sh', 'references/guide.md']);

    await userEvent.click(codeSpan('scripts/run.sh'));
    expect(window.location.hash).toBe(
      hashFromSkillFile({ scope: 'project', name: 'foo', path: 'scripts/run.sh' }),
    );

    await userEvent.click(codeSpan('references/guide.md'));
    expect(window.location.hash).toBe('#/.claude/skills/foo/references/guide.md');
    await vi.waitFor(() => expect(getSkillNameSnapshot()).not.toBeNull());
  });
});

describe('A skill name link in a skill document', () => {
  test.each([
    {
      view: 'Studio',
      studio: true,
      name: 'triage',
      hash: '#/__skills__/.claude/skills/triage/SKILL',
    },
    { view: 'plain', studio: false, name: 'review', hash: '#/.claude/skills/review/SKILL.md' },
  ])(
    'followed from the $view view opens the named skill in the same view',
    async ({ studio, name, hash }) => {
      let readBrainSkills = async () => emptySkillList();
      stubSkillLists(() => readBrainSkills());
      await vi.waitFor(() => expect(getSkillNameSnapshot()).not.toBeNull());

      const previousRead = Promise.withResolvers<Response>();
      const previousReadStarted = Promise.withResolvers<void>();
      readBrainSkills = () => {
        previousReadStarted.resolve();
        return previousRead.promise;
      };
      emitSkillsChanged();
      await previousReadStarted.promise;

      readBrainSkills = async () =>
        Response.json({
          skills: [
            {
              name,
              scope: 'project',
              path: `.claude/skills/${name}/SKILL.md`,
              installed: true,
              hosts: ['claude'],
            },
          ],
          truncated: false,
        });
      emitSkillsChanged();
      previousRead.resolve(emptySkillList());
      await vi.waitFor(() => expect(getSkillNameSnapshot()?.has(name)).toBe(true));
      publishListedDocuments({
        [`.claude/skills/${name}/SKILL`]: `.claude/skills/${name}/SKILL.md`,
      });
      onTestFinished(() => __resetPageListCacheForTests());
      publishStudioDocNames(new Set(studio ? [SKILL_DOC] : []));
      onTestFinished(() => publishStudioDocNames(new Set()));
      editor = mountLightEditor({
        content: `<p>Hand off to /${name} when stuck</p>`,
        extensions: [SkillPathLinks.configure({ docName: SKILL_DOC })],
      });

      const ref = document.querySelector<HTMLElement>(`.ProseMirror [data-skill-ref="${name}"]`);
      if (ref === null) throw new Error('the skill name is not linked');
      await userEvent.click(ref);

      expect(window.location.hash).toBe(hash);
    },
  );
});
