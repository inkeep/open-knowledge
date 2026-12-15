import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createPageRequest,
  createTestServer,
  fetchBacklinks,
  fetchDeadLinks,
  fetchDocumentContent,
  fetchForwardLinks,
  fetchLinkGraph,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

describe('skill SKILL.md → references/<x> inbound backlink (live index)', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await createTestServer();
  });
  afterEach(async () => {
    await server.cleanup();
  });

  async function putSkill(name: string, body: string): Promise<string> {
    const res = await cliFetch(brainApiUrl(server.port, `skills/${name}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body,
        frontmatter: { name, description: 'a skill with bundle refs' },
      }),
    });
    if (!res.ok) throw new Error(`skill PUT failed: ${res.status} ${await res.text()}`);
    const payload = (await res.json()) as { skill: { path: string } };
    return payload.skill.path.replace(/\/SKILL\.md$/, '');
  }
  async function putSkillFile(dir: string, path: string, content: string) {
    return createPageRequest(server, { path: `${dir}/${path}`, content });
  }
  async function backlinkSources(targetPath: string): Promise<string[]> {
    const res = await fetchBacklinks(server.port, targetPath);
    const data = (await res.json()) as { items?: Array<{ path: string }> };
    return Array.isArray(data.items) ? data.items.map((b) => b.path) : [];
  }

  async function forwardDocumentTargets(sourcePath: string): Promise<string[]> {
    const res = await fetchForwardLinks(server.port, sourcePath);
    const data = (await res.json()) as {
      items?: Array<{ kind: string; target?: string }>;
    };
    return (data.items ?? []).flatMap((link) =>
      link.kind === 'document' || link.kind === 'missing_document'
        ? [`${link.kind === 'document' ? 'resolved' : 'missing'}:${link.target ?? ''}`]
        : [],
    );
  }

  interface GraphNode {
    readonly key: string;
    readonly kind: string;
    readonly path?: string;
    readonly target?: string;
  }

  async function graphNeighborhood(
    path: string,
  ): Promise<{ nodes: GraphNode[]; links: Array<{ from: string; to: string }> }> {
    const res = await fetchLinkGraph(server.port, { path, degrees: 1 });
    const data = (await res.json()) as {
      nodes?: GraphNode[];
      links?: Array<{ from: string; to: string }>;
    };
    return { nodes: data.nodes ?? [], links: data.links ?? [] };
  }

  function documentKey(nodes: readonly GraphNode[], path: string): string | undefined {
    return nodes.find((node) => node.kind === 'document' && node.path === path)?.key;
  }

  async function expectBacklink(refDoc: string, skillDoc: string): Promise<void> {
    const landed = await pollUntil(
      async () => (await backlinkSources(`${refDoc}.md`)).includes(`${skillDoc}.md`),
      10_000,
      50,
    ).then(
      () => true,
      () => false,
    );
    if (!landed) {
      const graph = await graphNeighborhood(`${skillDoc}.md`);
      const dead = await (await fetchDeadLinks(server.port)).json();
      const readDoc = async (name: string) => {
        const r = await fetchDocumentContent(server.port, `${name}.md`);
        return `${r.status} ${JSON.stringify(await r.text()).slice(0, 240)}`;
      };
      throw new Error(
        `backlink ${skillDoc} -> ${refDoc} never landed.\n` +
          `  backlinks on refDoc: ${JSON.stringify(await backlinkSources(`${refDoc}.md`))}\n` +
          `  skillDoc graph nodes: ${JSON.stringify(graph.nodes.map((n) => n.path ?? n.target ?? n.key))}\n` +
          `  skillDoc graph links: ${JSON.stringify(graph.links)}\n` +
          `  dead links: ${JSON.stringify(dead).slice(0, 400)}\n` +
          `  GET skillDoc: ${await readDoc(skillDoc)}\n` +
          `  GET refDoc: ${await readDoc(refDoc)}\n` +
          `  skillDoc forward links: ` +
          `${JSON.stringify(await forwardDocumentTargets(`${skillDoc}.md`))}`,
      );
    }
  }

  test('a bundle-relative wiki-link from SKILL.md backlinks the reference doc', async () => {
    const dir = await putSkill('demo', '# Demo\n\nSee [[references/notes]] for the deep dive.\n');
    const refDoc = `${dir}/references/notes`;
    const skillDoc = `${dir}/SKILL`;

    const refRes = await putSkillFile(dir, 'references/notes.md', '# Notes\n\nBody.\n');
    expect(refRes.ok).toBe(true);

    await expectBacklink(refDoc, skillDoc);

    const forward = await forwardDocumentTargets(`${skillDoc}.md`);
    expect(forward).toContain(`resolved:${refDoc}.md`);
    expect(forward).not.toContain('missing:references/notes');
    expect(forward).not.toContain('resolved:references/notes.md');

    const graph = await graphNeighborhood(`${skillDoc}.md`);
    const skillKey = documentKey(graph.nodes, `${skillDoc}.md`);
    const refKey = documentKey(graph.nodes, `${refDoc}.md`);
    expect(skillKey).toBeDefined();
    expect(refKey).toBeDefined();
    expect(graph.links).toEqual(expect.arrayContaining([{ from: skillKey, to: refKey }]));
  }, 20000);

  test('a bundle-relative markdown link from SKILL.md backlinks the reference doc', async () => {
    const dir = await putSkill(
      'mdform',
      '# Demo\n\nSee [notes](references/notes.md) for context.\n',
    );
    const refDoc = `${dir}/references/notes`;
    const skillDoc = `${dir}/SKILL`;

    const refRes = await putSkillFile(dir, 'references/notes.md', '# Notes\n\nBody.\n');
    expect(refRes.ok).toBe(true);

    await expectBacklink(refDoc, skillDoc);
  }, 20000);
});
