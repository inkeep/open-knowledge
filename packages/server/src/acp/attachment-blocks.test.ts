import { pathToFileURL } from 'node:url';
import type { PromptCapabilities } from '@agentclientprotocol/sdk';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test, vi } from 'vitest';
import { localDocExtensions } from '../local-doc-extensions.ts';
import {
  type AttachmentPathResolver,
  buildPromptBlocks,
  partToBlock,
} from './attachment-blocks.ts';

const acceptingResolver: AttachmentPathResolver = async (requested) => ({
  abs: `/root/${requested}`,
  rel: requested,
  docName: null,
});

const docResolver: AttachmentPathResolver = async (requested) => ({
  abs: `/root/${requested}`,
  rel: requested,
  docName: requested.replace(/\.(md|mdx)$/, ''),
});

const rejectingResolver: AttachmentPathResolver = async (requested) => {
  throw new Error(`path escapes: ${requested}`);
};

function makeDeps(text = 'hello world', bytes = Buffer.from(text)) {
  return {
    attachmentSources: 'project' as const,
    docExtensions: localDocExtensions,
    stat: vi.fn(async () => ({ size: bytes.length }) as never),
    readFile: vi.fn(async (_p: unknown, encoding?: unknown) => {
      return encoding === 'utf8' ? text : bytes;
    }) as never,
  };
}

describe('partToBlock — images', () => {
  test('image + capabilities.image === true → image block', async () => {
    const part: AttachmentPart = {
      kind: 'image',
      data: 'AAAA',
      mimeType: 'image/png',
      name: 'shot.png',
    };
    const caps: PromptCapabilities = { image: true };
    const out = await partToBlock(part, caps, acceptingResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(out).toEqual({ block: { type: 'image', data: 'AAAA', mimeType: 'image/png' } });
  });

  test('image without capabilities.image → dropped with reason', async () => {
    const part: AttachmentPart = {
      kind: 'image',
      data: 'AAAA',
      mimeType: 'image/png',
      name: 'shot.png',
    };
    const out = await partToBlock(part, {}, acceptingResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(out).toEqual({
      dropped: true,
      reason: 'images-not-supported',
    });
  });
});

describe('partToBlock — files sent with the message', () => {
  const textBlob: AttachmentPart = {
    kind: 'blob',
    data: 'Trip budget',
    textPayload: true,
    mimeType: 'text/plain',
    name: 'notes.txt',
    sizeBytes: 11,
  };

  test('text WITH embeddedContext → resource carrying the text', async () => {
    expect(
      await partToBlock(textBlob, { embeddedContext: true }, acceptingResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      block: {
        type: 'resource',
        resource: { uri: 'attachment:///notes.txt', text: 'Trip budget', mimeType: 'text/plain' },
      },
    });
  });

  test('text WITHOUT embeddedContext → the text inlined in the prompt', async () => {
    expect(
      await partToBlock(textBlob, {}, acceptingResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      block: {
        type: 'text',
        text: '\n\n--- Attachment: notes.txt ---\nTrip budget\n--- End attachment ---',
      },
    });
  });

  test('binary bytes are dropped with a reason under either capability, never sent inline', async () => {
    const binary: AttachmentPart = { ...textBlob, textPayload: false, name: 'receipt.pdf' };
    for (const caps of [{ embeddedContext: true }, {}] as PromptCapabilities[]) {
      expect(
        await partToBlock(binary, caps, acceptingResolver, {
          attachmentSources: 'project',
          docExtensions: localDocExtensions,
        }),
      ).toEqual({
        dropped: true,
        reason: 'binary-not-supported',
      });
    }
  });
});

describe('partToBlock — passages quoted from a document', () => {
  const passage: AttachmentPart = {
    kind: 'blob',
    data: 'Refunds are issued within 30 days.',
    textPayload: true,
    mimeType: 'text/markdown',
    name: 'trip',
    source: {
      docName: 'notes/trip',
      selection: { kind: 'anchor', markdown: 'Refunds are issued within 30 days.' },
    },
  };

  test('reaches an agent with embedded context as a resource addressed by its document', async () => {
    expect(
      await partToBlock(passage, { embeddedContext: true }, docResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      block: {
        type: 'resource',
        resource: {
          uri: pathToFileURL('/root/notes/trip.md').href,
          text: 'Refunds are issued within 30 days.',
          mimeType: 'text/markdown',
        },
      },
    });
  });

  test('is addressed by the document’s own file when it is an mdx document', async () => {
    localDocExtensions.registerDocExtension('guides/setup', '.mdx');
    try {
      const fromMdx: AttachmentPart = {
        ...passage,
        source: { docName: 'guides/setup', selection: { kind: 'lines', startLine: 3, endLine: 5 } },
      };
      expect(
        await partToBlock(fromMdx, { embeddedContext: true }, docResolver, {
          attachmentSources: 'project',
          docExtensions: localDocExtensions,
        }),
      ).toMatchObject({
        block: { resource: { uri: pathToFileURL('/root/guides/setup.mdx').href } },
      });
    } finally {
      localDocExtensions.forgetDocExtension('guides/setup');
    }
  });

  test('embedded passages keep exact bytes and never resolve their source document path', async () => {
    const resolve = vi.fn(rejectingResolver);
    const embedded: AttachmentPart = {
      ...passage,
      data: '\uFEFFfirst\r\nsecond',
      name: 'setup (3-5)',
      source: { docName: 'guides/setup', selection: { kind: 'lines', startLine: 3, endLine: 5 } },
    };
    expect(
      await partToBlock(embedded, { embeddedContext: true }, resolve, {
        attachmentSources: 'embedded',
      }),
    ).toEqual({
      block: {
        type: 'resource',
        resource: {
          uri: 'attachment:///setup%20(3-5)',
          text: '\uFEFFfirst\r\nsecond',
          mimeType: 'text/markdown',
        },
      },
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('reaches an agent without embedded context as the same quoted text as any text file', async () => {
    expect(
      await partToBlock(passage, {}, docResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      block: {
        type: 'text',
        text: '\n\n--- Attachment: trip ---\nRefunds are issued within 30 days.\n--- End attachment ---',
      },
    });
  });

  test('is dropped with a reason when its document lies outside the brain', async () => {
    const outside: AttachmentPart = {
      ...passage,
      source: { docName: '../elsewhere', selection: { kind: 'inline', markdown: 'x' } },
    };
    expect(
      await partToBlock(outside, { embeddedContext: true }, rejectingResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      dropped: true,
      reason: 'path-refused',
    });
  });
});

describe('partToBlock — folders', () => {
  test('folder → resource_link with inode/directory mimetype', async () => {
    const part: AttachmentPart = { kind: 'folder', path: 'specs/foo', name: 'foo' };
    const out = await partToBlock(part, {}, acceptingResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/specs/foo',
        name: 'foo',
        mimeType: 'inode/directory',
      },
    });
  });

  test('folder that escapes the content root → dropped', async () => {
    const part: AttachmentPart = { kind: 'folder', path: '../secrets', name: 'secrets' };
    const out = await partToBlock(part, {}, rejectingResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(out).toEqual({
      dropped: true,
      reason: 'path-refused',
    });
  });
});

describe('partToBlock — files', () => {
  test('file WITHOUT embeddedContext → resource_link with mimeType + size', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const deps = makeDeps('# hi');
    const out = await partToBlock(part, {}, acceptingResolver, deps);
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/notes.md',
        name: 'notes.md',
        mimeType: 'text/markdown',
        size: 4,
      },
    });
    expect(deps.readFile).not.toHaveBeenCalled();
  });

  test('text file WITH embeddedContext → resource + TextResourceContents', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const caps: PromptCapabilities = { embeddedContext: true };
    const deps = makeDeps('# hi');
    const out = await partToBlock(part, caps, acceptingResolver, deps);
    expect(out).toEqual({
      block: {
        type: 'resource',
        resource: {
          uri: 'file:///root/notes.md',
          text: '# hi',
          mimeType: 'text/markdown',
        },
      },
    });
  });

  test('binary file WITH embeddedContext → resource_link (Zed-aligned; never inline bytes)', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'assets/logo.png', name: 'logo.png' };
    const caps: PromptCapabilities = { embeddedContext: true };
    const bytes = Buffer.from([1, 2, 3, 4]);
    const deps = makeDeps('', bytes);
    const out = await partToBlock(part, caps, acceptingResolver, deps);
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/assets/logo.png',
        name: 'logo.png',
        mimeType: 'image/png',
        size: bytes.length,
      },
    });
    expect(deps.readFile).not.toHaveBeenCalled();
  });

  test('oversized file falls back to resource_link even under embeddedContext', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'big.txt', name: 'big.txt' };
    const caps: PromptCapabilities = { embeddedContext: true };
    const deps = {
      attachmentSources: 'project' as const,
      docExtensions: localDocExtensions,
      stat: vi.fn(async () => ({ size: 10 * 1024 * 1024 }) as never),
      readFile: vi.fn(),
    };
    const out = await partToBlock(part, caps, acceptingResolver, deps as never);
    expect(out).toHaveProperty('block.type', 'resource_link');
    expect(deps.readFile).not.toHaveBeenCalled();
  });

  test('missing files are dropped with a bounded unavailable reason', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'gone.md', name: 'gone.md' };
    const deps = {
      attachmentSources: 'project' as const,
      docExtensions: localDocExtensions,
      stat: vi.fn(async () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      }) as never,
      readFile: vi.fn(),
    };
    const out = await partToBlock(part, {}, acceptingResolver, deps);
    expect(out).toEqual({
      dropped: true,
      reason: 'file-unavailable',
    });
  });
});

describe('partToBlock — in-scope markdown docs read through the doc seam', () => {
  function diskDeps() {
    return {
      attachmentSources: 'project' as const,
      docExtensions: localDocExtensions,
      stat: vi.fn(async () => ({ size: 9 }) as never),
      readFile: vi.fn(async () => 'DISK TEXT') as never,
    };
  }

  test('embeds the seam text, not the disk bytes', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const caps: PromptCapabilities = { embeddedContext: true };
    const out = await partToBlock(part, caps, docResolver, {
      ...diskDeps(),
      readDocText: async () => 'LIVE SEAM TEXT',
    });
    expect(out).toEqual({
      block: {
        type: 'resource',
        resource: {
          uri: 'file:///root/notes.md',
          text: 'LIVE SEAM TEXT',
          mimeType: 'text/markdown',
        },
      },
    });
  });

  test('resource_link size is the byte length of the same read, not a stat', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const seamText = 'héllo — ünïcode';
    const out = await partToBlock(part, {}, docResolver, {
      ...diskDeps(),
      readDocText: async () => seamText,
    });
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/notes.md',
        name: 'notes.md',
        mimeType: 'text/markdown',
        size: Buffer.byteLength(seamText, 'utf8'),
      },
    });
    expect(Buffer.byteLength(seamText, 'utf8')).toBeGreaterThan(seamText.length);
  });

  test('a doc above the embed cap rides as resource_link even under embeddedContext', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'big.md', name: 'big.md' };
    const caps: PromptCapabilities = { embeddedContext: true };
    const big = 'x'.repeat(600 * 1024);
    const out = await partToBlock(part, caps, docResolver, {
      ...diskDeps(),
      readDocText: async () => big,
    });
    expect(out).toHaveProperty('block.type', 'resource_link');
    expect(out).toHaveProperty('block.size', big.length);
  });

  test('an absent doc drops even when a same-named disk file would stat', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'ghost.md', name: 'ghost.md' };
    const deps = diskDeps();
    const out = await partToBlock(part, { embeddedContext: true }, docResolver, {
      ...deps,
      readDocText: async () => null,
    });
    expect(out).toEqual({
      dropped: true,
      reason: 'file-unavailable',
    });
  });

  test('a seam read failure drops with a warning instead of failing the turn', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const out = await partToBlock(part, { embeddedContext: true }, docResolver, {
      ...diskDeps(),
      readDocText: async () => {
        throw new Error('replay backend unavailable');
      },
    });
    expect(out).toEqual({
      dropped: true,
      reason: 'file-read-failed',
    });
  });

  test('without the seam hook a doc-classified path still reads from disk', async () => {
    const part: AttachmentPart = { kind: 'file', path: 'notes.md', name: 'notes.md' };
    const out = await partToBlock(part, { embeddedContext: true }, docResolver, diskDeps());
    expect(out).toHaveProperty('block.resource.text', 'DISK TEXT');
  });
});

describe('buildPromptBlocks', () => {
  test('leads with the text block (with file/folder markers prepended), then appends parts', async () => {
    const parts: AttachmentPart[] = [
      { kind: 'folder', path: 'specs', name: 'specs' },
      { kind: 'image', data: 'AAAA', mimeType: 'image/png', name: 'shot.png' },
    ];
    const caps: PromptCapabilities = { image: true };
    const { blocks, dropped } = await buildPromptBlocks(
      'look at this',
      parts,
      caps,
      acceptingResolver,
      { attachmentSources: 'project', docExtensions: localDocExtensions },
    );
    expect(dropped).toEqual([]);
    expect(blocks).toEqual([
      { type: 'text', text: '[specs](specs)\n\nlook at this' },
      {
        type: 'resource_link',
        uri: 'file:///root/specs',
        name: 'specs',
        mimeType: 'inode/directory',
      },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]);
  });

  test('file-only attachment on empty text → marker becomes the whole text', async () => {
    const parts: AttachmentPart[] = [{ kind: 'file', path: 'notes.md', name: 'notes.md' }];
    const { blocks } = await buildPromptBlocks('', parts, {}, acceptingResolver, makeDeps('# hi'));
    expect(blocks[0]).toEqual({ type: 'text', text: '[notes.md](notes.md)' });
  });

  test('a dropped part does not stop later parts from converting', async () => {
    const parts: AttachmentPart[] = [
      { kind: 'image', data: 'AAAA', mimeType: 'image/png', name: 'shot.png' },
      { kind: 'folder', path: 'specs', name: 'specs' },
    ];
    const { blocks, dropped } = await buildPromptBlocks('here', parts, {}, acceptingResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(blocks.map((b) => b.type)).toEqual(['text', 'resource_link']);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.part.kind).toBe('image');
  });

  test('undefined attachments → text-only block, no drops', async () => {
    const { blocks, dropped } = await buildPromptBlocks(
      'plain',
      undefined,
      undefined,
      acceptingResolver,
      { attachmentSources: 'project', docExtensions: localDocExtensions },
    );
    expect(blocks).toEqual([{ type: 'text', text: 'plain' }]);
    expect(dropped).toEqual([]);
  });
});

describe('buildPromptBlocks — notes on quoted passages', () => {
  const quoted = (docName: string, data: string, note?: string): AttachmentPart => ({
    kind: 'blob',
    data,
    textPayload: true,
    mimeType: 'text/markdown',
    name: docName,
    source: { docName, selection: { kind: 'inline', markdown: data } },
    ...(note === undefined ? {} : { note }),
  });
  const cards = [
    quoted('refunds', 'Refunds take 30 days.', 'Is this still true?'),
    quoted('pricing', 'Plans start at $10.'),
    quoted('setup', 'Install the CLI.', '  Shorten it.\n'),
    quoted('faq', 'Ask us anything.', '   '),
  ];

  test('each note follows its own passage, in card order, for an agent with embedded context', async () => {
    const { blocks, dropped } = await buildPromptBlocks(
      'make these consistent',
      cards,
      { embeddedContext: true },
      docResolver,
      { attachmentSources: 'project', docExtensions: localDocExtensions },
    );
    expect(dropped).toEqual([]);
    expect(blocks).toEqual([
      { type: 'text', text: 'make these consistent' },
      expect.objectContaining({
        type: 'resource',
        resource: expect.objectContaining({ text: 'Refunds take 30 days.' }),
      }),
      { type: 'text', text: '\n\nNote on the passage above: Is this still true?' },
      expect.objectContaining({
        type: 'resource',
        resource: expect.objectContaining({ text: 'Plans start at $10.' }),
      }),
      expect.objectContaining({
        type: 'resource',
        resource: expect.objectContaining({ text: 'Install the CLI.' }),
      }),
      { type: 'text', text: '\n\nNote on the passage above: Shorten it.' },
      expect.objectContaining({
        type: 'resource',
        resource: expect.objectContaining({ text: 'Ask us anything.' }),
      }),
    ]);
  });

  test('embedded passage provenance precedes its authored note without consulting a catalog', async () => {
    const resolve = vi.fn(rejectingResolver);
    const passage: AttachmentPart = {
      kind: 'blob',
      data: '\uFEFFalpha\r\nbeta',
      textPayload: true,
      mimeType: 'text/markdown',
      name: 'LICENSE (selection)',
      source: { docName: 'LICENSE', selection: { kind: 'inline', markdown: 'alpha' } },
      note: 'Compare this.',
    };
    const result = await buildPromptBlocks(
      'review',
      [passage],
      { embeddedContext: true },
      resolve,
      { attachmentSources: 'embedded' },
    );
    expect(result).toEqual({
      blocks: [
        { type: 'text', text: 'review' },
        {
          type: 'resource',
          resource: {
            uri: 'attachment:///LICENSE%20(selection)',
            text: '\uFEFFalpha\r\nbeta',
            mimeType: 'text/markdown',
          },
        },
        { type: 'text', text: '\n\nSource document: LICENSE (inline selection)' },
        { type: 'text', text: '\n\nNote on the passage above: Compare this.' },
      ],
      dropped: [],
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('each note follows its own passage for an agent without embedded context', async () => {
    const { blocks } = await buildPromptBlocks('make these consistent', cards, {}, docResolver, {
      attachmentSources: 'project',
      docExtensions: localDocExtensions,
    });
    expect(blocks.map((block) => (block.type === 'text' ? block.text : block.type))).toEqual([
      'make these consistent',
      '\n\n--- Attachment: refunds ---\nRefunds take 30 days.\n--- End attachment ---',
      '\n\nNote on the passage above: Is this still true?',
      '\n\n--- Attachment: pricing ---\nPlans start at $10.\n--- End attachment ---',
      '\n\n--- Attachment: setup ---\nInstall the CLI.\n--- End attachment ---',
      '\n\nNote on the passage above: Shorten it.',
      '\n\n--- Attachment: faq ---\nAsk us anything.\n--- End attachment ---',
    ]);
  });

  test('the note of a passage that cannot be sent is left out with it', async () => {
    const outside = quoted('../elsewhere', 'Somewhere else.', 'Compare with this.');
    const { blocks, dropped } = await buildPromptBlocks(
      'look',
      [outside, cards[0] as AttachmentPart],
      { embeddedContext: true },
      async (requested) => {
        if (requested.startsWith('..')) throw new Error(`path escapes: ${requested}`);
        return docResolver(requested);
      },
      { attachmentSources: 'project', docExtensions: localDocExtensions },
    );
    expect(dropped.map((entry) => entry.part)).toEqual([outside]);
    expect(blocks.filter((block) => block.type === 'text')).toEqual([
      { type: 'text', text: 'look' },
      { type: 'text', text: '\n\nNote on the passage above: Is this still true?' },
    ]);
  });

  test('a note names each person it mentions with their tag, and each file by its name and brain path', async () => {
    const mentioning: AttachmentPart = {
      ...quoted(
        'refunds',
        'Refunds take 30 days.',
        'Ask <@usr_7km2xp9qa4ls> to check [Plan](/notes/plan.md) and [[guides/intro.mdx#start|the intro]]',
      ),
      noteMentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
    };
    const expected =
      '\n\nNote on the passage above: Ask @Dana Scully (<@usr_7km2xp9qa4ls>) to check Plan (notes/plan.md) and the intro (guides/intro.mdx#start)';

    for (const capabilities of [{ embeddedContext: true }, {}]) {
      const { blocks } = await buildPromptBlocks('look', [mentioning], capabilities, docResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      });
      expect(blocks.at(-1)).toEqual({ type: 'text', text: expected });
    }
  });
});

describe('path attachment delivery', () => {
  test('delivers an outside path verbatim without resolving, statting or reading it', async () => {
    const path = '/Downloads/nonce # café.pdf';
    const resolve = vi.fn(rejectingResolver);
    const deps = makeDeps();
    const part: AttachmentPart = {
      kind: 'path',
      path,
      name: 'nonce # café.pdf',
      attachmentKind: 'file',
      sizeBytes: 0,
    };
    const result = await buildPromptBlocks('inspect it', [part], {}, resolve, deps);
    expect(result).toEqual({
      blocks: [{ type: 'text', text: `${path}\n\ninspect it` }],
      dropped: [],
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(deps.stat).not.toHaveBeenCalled();
    expect(deps.readFile).not.toHaveBeenCalled();
  });
});

describe('accepted attachment markers', () => {
  test.each(['assets/screenshot.png', '/Downloads/screenshot #1.png'])(
    'images carry their original path %s with inline bytes',
    async (path) => {
      const part: AttachmentPart = {
        kind: 'image',
        path,
        name: 'screenshot.png',
        data: 'AAAA',
        mimeType: 'image/png',
      };
      expect(
        await buildPromptBlocks('inspect', [part], { image: true }, rejectingResolver, {
          attachmentSources: 'project',
          docExtensions: localDocExtensions,
        }),
      ).toEqual({
        blocks: [
          { type: 'text', text: `${path}\n\ninspect` },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        dropped: [],
      });
      expect(
        await buildPromptBlocks('inspect', [part], { image: false }, rejectingResolver, {
          attachmentSources: 'project',
          docExtensions: localDocExtensions,
        }),
      ).toEqual({
        blocks: [{ type: 'text', text: `${path}\n\ninspect` }],
        dropped: [],
      });
    },
  );
  test('refused contained paths leave no misleading marker while the next accepted part survives', async () => {
    const parts: AttachmentPart[] = [
      { kind: 'file', path: '../private.pdf', name: 'private.pdf' },
      {
        kind: 'path',
        path: '/Downloads/accepted.pdf',
        name: 'accepted.pdf',
        attachmentKind: 'file',
        sizeBytes: 0,
      },
    ];
    expect(
      await buildPromptBlocks('inspect', parts, {}, rejectingResolver, {
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
      }),
    ).toEqual({
      blocks: [{ type: 'text', text: '/Downloads/accepted.pdf\n\ninspect' }],
      dropped: [{ part: parts[0], reason: 'path-refused' }],
    });
  });
});

describe('brain files', () => {
  const openPage: AttachmentPart = {
    kind: 'project-file',
    path: 'notes/index.md',
    name: 'index',
    open: true,
  };
  const neverRead = () => ({
    readFile: vi.fn() as never,
    stat: vi.fn() as never,
  });

  test('a Cloud page reaches the agent as a link to the brain path, never its text', async () => {
    const io = neverRead();
    const out = await partToBlock(openPage, { embeddedContext: true }, acceptingResolver, {
      attachmentSources: 'embedded',
      ...io,
    });
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'openknowledge:///notes/index.md',
        name: 'notes/index.md',
        mimeType: 'text/markdown',
      },
    });
    expect(io.readFile).not.toHaveBeenCalled();
    expect(io.stat).not.toHaveBeenCalled();
  });

  test('a Cloud upload carries its media type and none of its bytes', async () => {
    const io = neverRead();
    const out = await partToBlock(
      { kind: 'project-file', path: 'assets/my diagram.png', name: 'my diagram.png' },
      { embeddedContext: true, image: true },
      acceptingResolver,
      { attachmentSources: 'embedded', ...io },
    );
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'openknowledge:///assets/my%20diagram.png',
        name: 'assets/my diagram.png',
        mimeType: 'image/png',
      },
    });
    expect(io.readFile).not.toHaveBeenCalled();
  });

  test('a local page is linked by its file, never embedded', async () => {
    const readDocText = vi.fn(async () => 'BODY');
    const out = await partToBlock(openPage, { embeddedContext: true }, docResolver, {
      ...makeDeps(),
      readDocText,
    });
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/notes/index.md',
        name: 'notes/index.md',
        mimeType: 'text/markdown',
      },
    });
    expect(readDocText).not.toHaveBeenCalled();
  });

  test('the open page and open file are named ahead of mentions and the message', async () => {
    const cases: Array<[AttachmentPart, string]> = [
      [openPage, 'Open page: [index](notes/index.md)'],
      [
        { kind: 'project-file', path: 'assets/diagram.png', name: 'diagram.png', open: true },
        'Open file: [diagram.png](assets/diagram.png)',
      ],
    ];
    for (const [open, line] of cases) {
      const { blocks, dropped } = await buildPromptBlocks(
        'compare these',
        [{ kind: 'project-file', path: 'plans/roadmap.md', name: 'roadmap' }, open],
        {},
        acceptingResolver,
        { attachmentSources: 'embedded' },
      );
      expect(dropped).toEqual([]);
      expect(blocks[0]).toEqual({
        type: 'text',
        text: `${line}\n[roadmap](plans/roadmap.md)\n\ncompare these`,
      });
      expect(blocks.slice(1).map((block) => block.type)).toEqual([
        'resource_link',
        'resource_link',
      ]);
    }
  });

  test('a slash command still starts the message when a page is open', async () => {
    const { blocks } = await buildPromptBlocks('/compact', [openPage], {}, acceptingResolver, {
      attachmentSources: 'embedded',
    });
    expect(blocks).toEqual([
      { type: 'text', text: '/compact' },
      {
        type: 'resource_link',
        uri: 'openknowledge:///notes/index.md',
        name: 'notes/index.md',
        mimeType: 'text/markdown',
      },
    ]);
  });

  test.each([
    ['notes/index.md', 'text/markdown'],
    ['notes/guide.mdx', 'text/mdx'],
    ['src/app.ts', undefined],
    ['media/clip.mp4', 'video/mp4'],
    ['assets/diagram.png', 'image/png'],
    ['assets/logo.svg', 'image/svg+xml'],
  ])('a linked %s carries media type %s', async (path, mimeType) => {
    const out = await partToBlock(
      { kind: 'project-file', path, name: path },
      { embeddedContext: true },
      acceptingResolver,
      { attachmentSources: 'embedded' },
    );
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: `openknowledge:///${path}`,
        name: path,
        ...(mimeType !== undefined ? { mimeType } : {}),
      },
    });
  });

  test('a slash command with a mention keeps the command first and names the mention after it', async () => {
    const { blocks } = await buildPromptBlocks(
      '/review',
      [{ kind: 'project-file', path: 'plans/roadmap.md', name: 'roadmap' }, openPage],
      {},
      acceptingResolver,
      { attachmentSources: 'embedded' },
    );
    expect(blocks[0]).toEqual({ type: 'text', text: '/review\n\n[roadmap](plans/roadmap.md)' });
    expect(blocks.slice(1).map((block) => block.type)).toEqual(['resource_link', 'resource_link']);
  });

  test.each([
    ['notes/index.md', 'Open page'],
    ['notes/guide.mdx', 'Open page'],
    ['src/app.ts', 'Open file'],
    ['media/clip.mp4', 'Open file'],
    ['assets/diagram.png', 'Open file'],
  ])('an open %s is named as "%s"', async (path, label) => {
    const { blocks } = await buildPromptBlocks(
      'look',
      [{ kind: 'project-file', path, name: path, open: true }],
      {},
      acceptingResolver,
      { attachmentSources: 'embedded' },
    );
    expect(blocks[0]).toEqual({ type: 'text', text: `${label}: [${path}](${path})\n\nlook` });
  });

  test('a mentioned .ts file is embedded as text without a video media type', async () => {
    const deps = makeDeps('export const x = 1;');
    const out = await partToBlock(
      { kind: 'file', path: 'src/app.ts', name: 'app.ts' },
      { embeddedContext: true },
      acceptingResolver,
      deps,
    );
    expect(out).toEqual({
      block: {
        type: 'resource',
        resource: { uri: 'file:///root/src/app.ts', text: 'export const x = 1;' },
      },
    });
  });

  test('a dropped .svg stays an image link and is never embedded as text', async () => {
    const deps = makeDeps('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const out = await partToBlock(
      { kind: 'file', path: 'assets/logo.svg', name: 'logo.svg' },
      { embeddedContext: true },
      acceptingResolver,
      deps,
    );
    expect(out).toEqual({
      block: {
        type: 'resource_link',
        uri: 'file:///root/assets/logo.svg',
        name: 'logo.svg',
        mimeType: 'image/svg+xml',
        size: expect.any(Number),
      },
    });
    expect(deps.readFile).not.toHaveBeenCalled();
  });

  test('a path outside the brain is dropped, not linked', async () => {
    const out = await partToBlock(openPage, {}, rejectingResolver, {
      attachmentSources: 'embedded',
    });
    expect(out).toEqual({ dropped: true, reason: 'path-refused' });
  });
});
