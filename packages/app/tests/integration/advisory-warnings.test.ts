import type { Warning } from '@inkeep/openknowledge-core/public-api';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentPatchRequest,
  agentWriteMdRequest,
  createPublicationHold,
  createTestServer,
  frontmatterPatchRequest,
  getServerState,
  type TestServer,
} from './test-harness.ts';

let server: TestServer;
const publication = createPublicationHold();

beforeAll(async () => {
  server = await createTestServer({ ...publication.options });
}, HARNESS_BOOT_TIMEOUT_MS);

afterEach(() => {
  publication.release();
});

afterAll(async () => {
  await server.cleanup();
});

interface WriteResponse {
  appliedAt?: string;
  warnings?: Warning[];
  brokenLinks?: { href: string }[];
  brokenLinkSuppression?: { reason: string; count: number };
  [key: string]: unknown;
}

async function writeMd(
  markdown: string,
  documentPath: string,
  position: 'append' | 'prepend' | 'replace' = 'replace',
): Promise<{ status: number; body: WriteResponse }> {
  const res = await agentWriteMdRequest(server.port, { markdown, position, documentPath });
  return { status: res.status, body: (await res.json()) as WriteResponse };
}

async function patchDoc(
  documentPath: string,
  find: string,
  replace: string,
): Promise<{ status: number; body: WriteResponse }> {
  const res = await agentPatchRequest(server, { documentPath, find, replace });
  return { status: res.status, body: (await res.json()) as WriteResponse };
}

const uniqueDoc = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}.md`;

const INVALID_SEQUENCE_FENCE =
  '# Doc\n\n```mermaid\nsequenceDiagram\n    A->>B: payload + nonce; cookie cleared\n```\n';
const VALID_FENCE = '# Doc\n\n```mermaid\ngraph LR\n  A-->B\n```\n';

describe('advisory warnings on POST /api/agent-write-md', () => {
  test('an invalid mermaid fence yields a locator + line-numbered warning', async () => {
    const documentPath = uniqueDoc('rw-invalid');
    const { status, body } = await writeMd(INVALID_SEQUENCE_FENCE, documentPath);
    expect(status).toBe(200);
    expect(body.warnings).toHaveLength(1);
    const w = body.warnings?.[0];
    expect(w?.code).toBe('mermaid_parse_error');
    expect(w?.detail).toMatch(
      /^Mermaid diagram 1 in the document, starting "sequenceDiagram", will not render \(line [1-9]\d* of the diagram\): .*Parse error/s,
    );
    expect(body.warning).toBeUndefined();
  });

  test('valid fences and fence-less docs carry no render warnings', async () => {
    const valid = await writeMd(VALID_FENCE, uniqueDoc('rw-valid'));
    expect(valid.status).toBe(200);
    expect((valid.body.warnings ?? []).filter((w) => w.code === 'mermaid_parse_error')).toEqual([]);

    const plain = await writeMd('# Plain\n\nNo diagrams.', uniqueDoc('rw-plain'));
    expect(plain.status).toBe(200);
    expect((plain.body.warnings ?? []).filter((w) => w.code === 'mermaid_parse_error')).toEqual([]);
  });

  test('append composition is validated on the post-write state', async () => {
    const documentPath = uniqueDoc('rw-append');
    const first = await writeMd('```mermaid\ngraph LR\n  A-->B', documentPath);
    expect((first.body.warnings ?? []).filter((w) => w.code === 'mermaid_parse_error')).toEqual([]);

    const second = await writeMd('\nplain prose now inside the fence', documentPath, 'append');
    expect(second.status).toBe(200);
    const render = (second.body.warnings ?? []).filter((w) => w.code === 'mermaid_parse_error');
    expect(render).toHaveLength(1);
    const w = render[0];
    expect(w?.detail).toContain('starting "graph LR"');
  });

  test('the write lands byte-faithfully regardless of warnings (advisory only)', async () => {
    const documentPath = uniqueDoc('rw-faithful');
    const { status, body } = await writeMd(INVALID_SEQUENCE_FENCE, documentPath);
    expect(status).toBe(200);
    expect(typeof body.appliedAt).toBe('string');
    const state = getServerState(server, documentPath);
    expect(state?.ytext.toString()).toContain('A->>B: payload + nonce; cookie cleared');
    expect(state?.ytext.toString()).toBe(INVALID_SEQUENCE_FENCE);
  });
});

describe('advisory warnings on POST /api/frontmatter-patch', () => {
  test('a reconciled out-of-band edit reaches warnings[]', async () => {
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const documentPath = uniqueDoc('rw-fm');
    await writeMd('---\ntitle: v1\n---\n\n# Doc\n\nbody-v1\n', documentPath);
    const pollDelay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 100; i++) {
      if (getServerState(server, documentPath)?.ytext.toString().includes('body-v1')) break;
      await pollDelay(20);
    }
    publication.holdIntake(documentPath);
    writeFileSync(
      join(server.contentDir, documentPath),
      '---\ntitle: v1\n---\n\n# Doc\n\nbody-v2-native\n',
      'utf-8',
    );
    const res = await frontmatterPatchRequest(server, documentPath, { set: { status: 'draft' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as WriteResponse;
    expect(body.warnings?.map((w) => w.code)).toEqual(['disk_edit_reconciled']);
    expect(body.warning).toBeUndefined();
  });
});

describe('advisory co-occurrence (the unification win: no masking)', () => {
  test('a reconciled out-of-band edit and a broken fence surface together', async () => {
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const documentPath = uniqueDoc('rw-cooccur');
    await writeMd('# V1\n\nbody-v1\n', documentPath);
    const pollDelay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 100; i++) {
      if (getServerState(server, documentPath)?.ytext.toString().includes('body-v1')) break;
      await pollDelay(20);
    }
    publication.holdIntake(documentPath);
    writeFileSync(
      join(server.contentDir, documentPath),
      '# V2 NATIVE OUT-OF-BAND EDIT\n\nbody-v2-native\n',
      'utf-8',
    );
    const { status, body } = await writeMd(
      '\n```mermaid\nsequenceDiagram\n  A->>B: hi; there\n```\n',
      documentPath,
      'append',
    );
    expect(status).toBe(200);
    const kinds = (body.warnings ?? []).map((w) => w.code).sort();
    expect(kinds).toEqual(['disk_edit_reconciled', 'mermaid_parse_error']);
    expect(body.warning).toBeUndefined();
  });
});

describe('advisory warnings on POST /api/agent-patch', () => {
  test('a body edit that breaks a fence yields a warning', async () => {
    const documentPath = uniqueDoc('rw-patch');
    await writeMd(VALID_FENCE, documentPath);
    const { status, body } = await patchDoc(documentPath, 'A-->B', 'A[unclosed --> B');
    expect(status).toBe(200);
    expect(body.warnings).toHaveLength(1);
    const w = body.warnings?.[0];
    expect(w?.detail).toContain('starting "graph LR"');
  });

  test('an unrelated edit surfaces a pre-existing broken fence with its locator', async () => {
    const documentPath = uniqueDoc('rw-preexisting');
    await writeMd(`${INVALID_SEQUENCE_FENCE}\nTrailing prose paragraph.\n`, documentPath);
    const { status, body } = await patchDoc(documentPath, 'Trailing prose', 'Edited prose');
    expect(status).toBe(200);
    expect(body.warnings).toHaveLength(1);
    const w = body.warnings?.[0];
    expect(w?.code).toBe('mermaid_parse_error');
    expect(w?.detail).toContain('Mermaid diagram 1 in the document, starting "sequenceDiagram"');
  });

  test('an edit fixing the only broken fence clears the warning', async () => {
    const documentPath = uniqueDoc('rw-fix');
    await writeMd(INVALID_SEQUENCE_FENCE, documentPath);
    const { body } = await patchDoc(documentPath, 'nonce; cookie cleared', 'nonce, cookie cleared');
    expect(body).not.toHaveProperty('warnings');
  });
});

describe('broken links on the agent write path', () => {
  const linkWarnings = (r: { body: WriteResponse }) => r.body.warnings ?? [];
  const brokenHrefs = (r: { body: WriteResponse }) => (r.body.brokenLinks ?? []).map((l) => l.href);

  test('a dead link written by THIS write is listed in brokenLinks immediately (no index-debounce race), with no link warning', async () => {
    const target = `rw-ghost-${crypto.randomUUID().slice(0, 8)}`;
    const written = await writeMd(`# Doc\n\nSee [[${target}]].\n`, uniqueDoc('rw-dead-link'));
    expect(written.status).toBe(200);
    expect(brokenHrefs(written)).toEqual([`[[${target}]]`]);
    expect(linkWarnings(written)).toEqual([]);
  });

  test('a resolving link is not listed, and a missing one is listed with validation.links=off too', async () => {
    const existing = uniqueDoc('rw-existing');
    await writeMd('# Exists\n', existing);
    const good = await writeMd(`# Doc\n\nSee [[${existing}]].\n`, uniqueDoc('rw-good-link'));
    expect(good.status).toBe(200);
    expect(brokenHrefs(good)).toEqual([]);

    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const cfgPath = join(server.contentDir, '.openknowledge', 'config.yml');
    writeFileSync(cfgPath, 'validation:\n  links: off\n', 'utf-8');
    try {
      const unmarked = await writeMd(
        '# Doc\n\nSee [[definitely-missing-target]].\n',
        uniqueDoc('rw-off'),
      );
      expect(unmarked.status).toBe(200);
      expect(brokenHrefs(unmarked)).toEqual(['[[definitely-missing-target]]']);
      expect(linkWarnings(unmarked)).toEqual([]);
    } finally {
      writeFileSync(cfgPath, '', 'utf-8');
    }
  });

  test('the reserved-log policy suppresses a log page broken links and leaves its siblings listed', async () => {
    const target = `rw-log-ghost-${crypto.randomUUID().slice(0, 8)}`;
    const body = `# Log\n\nSee [[${target}]].\n`;
    const logDoc = `rw-logdir-${crypto.randomUUID().slice(0, 8)}/log.md`;

    const suppressed = await writeMd(body, logDoc);
    expect(suppressed.status).toBe(200);
    expect(suppressed.body.brokenLinks).toEqual([]);
    expect(suppressed.body.brokenLinkSuppression).toEqual({
      reason: 'reserved-log-policy',
      count: 1,
    });
    expect(linkWarnings(suppressed)).toEqual([]);

    const ordinary = await writeMd(body, uniqueDoc('rw-logsibling'));
    expect(ordinary.status).toBe(200);
    expect(brokenHrefs(ordinary)).toEqual([`[[${target}]]`]);
    expect(ordinary.body.brokenLinkSuppression).toBeNull();
  });
});
