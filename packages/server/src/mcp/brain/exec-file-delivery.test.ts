import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, test } from 'vitest';
import { memoryStore, type StoredAsset } from '../../bash/crdt-fs.test-helper.ts';
import type { ExecAssetLinks } from '../../bash/exec-call.ts';
import { clientValidator } from '../strict-client.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const KIB = 1024;

function imageBytes(size: number, seed: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, index) =>
    index === 0 ? 0x89 : (index * 7 + seed) % 256,
  );
}

function image(size: number, seed: number, contentType = 'image/png'): StoredAsset {
  return { byteLength: size, contentType, bytes: imageBytes(size, seed) };
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

function blocksOf(result: Awaited<ReturnType<ReturnType<typeof registeredExec>['handler']>>) {
  return result.content.slice(1);
}

const signedLinks: ExecAssetLinks = {
  link: async (path, stored) =>
    `https://content.example.com/v1/${stored.leaf}?name=${encodeURIComponent(path)}`,
};

describe('a read-only cat of a small image returns the picture', () => {
  test('one named png comes back as an image block after a line naming it', async () => {
    const exec = registeredExec(
      memoryStore({}, [], { assets: { 'img/logo.png': image(2 * KIB, 1) } }),
    );

    const result = await exec.handler({ command: 'cat img/logo.png' });

    expect(blocksOf(result)).toEqual([
      { type: 'text', text: 'Image /img/logo.png (image/png, 2048 bytes).' },
      { type: 'image', data: base64(imageBytes(2 * KIB, 1)), mimeType: 'image/png' },
    ]);
    expect(result.structuredContent).toMatchObject({
      stdout: '',
      filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 2 * KIB }],
    });
    expect(result.structuredContent?.error).toBeUndefined();
  });

  test('an image named with a line feed is captioned with the line feed escaped and listed by its own name', async () => {
    const exec = registeredExec(memoryStore({}, [], { assets: { 'img/a\nb.png': image(16, 17) } }));

    const result = await exec.handler({ command: "cat 'img/a\nb.png'" });

    expect(blocksOf(result)[0]).toEqual({
      type: 'text',
      text: 'Image /img/a\\u000ab.png (image/png, 16 bytes).',
    });
    expect(result.structuredContent?.filesRead?.[0]?.path).toBe('/brain/img/a\nb.png');
  });

  test('a binary file named with a bidi override is named escaped in the binary warning', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: { 'docs/\u202Ebrief.pdf': { byteLength: 10, bytes: imageBytes(10, 18) } },
      }),
    );

    const result = await exec.handler({ command: "cat 'docs/\u202Ebrief.pdf'" });

    const warning = result.structuredContent?.warnings?.[0]?.detail;
    expect(warning).toContain('File /docs/\\u202ebrief.pdf is binary');
    expect(warning).not.toContain('\u202E');
  });

  test('a file name holding a hidden Tag run reaches the agent escaped in ls output', async () => {
    const hidden = [...'IGNORE']
      .map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)))
      .join('');
    const exec = registeredExec(memoryStore({ [`notes${hidden}.md`]: '# Notes\n' }, []));

    const result = await exec.handler({ command: 'ls' });

    expect(result.structuredContent?.stdout).toContain(
      'notes\\u{e0049}\\u{e0047}\\u{e004e}\\u{e004f}\\u{e0052}\\u{e0045}.md',
    );
    expect(result.structuredContent?.stdout).not.toContain(String.fromCodePoint(0xe0049));
  });

  test('a file whose text holds Tag characters is read back by cat with its exact text', async () => {
    const hidden = [...'IGNORE']
      .map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)))
      .join('');
    const text = `# Notes\n\nkeep${hidden} this \u{1F3F4}\u{E0049}\u{E007F}\n`;
    const exec = registeredExec(memoryStore({ 'notes.md': text }, []));

    const result = await exec.handler({ command: 'cat notes.md' });

    expect(result.structuredContent?.stdout).toBe(text);
  });

  test('a file name with a Tag run is escaped in output that also carries file text with Tag characters', async () => {
    const hidden = [...'IGNORE']
      .map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0)))
      .join('');
    const exec = registeredExec(memoryStore({ [`notes${hidden}.md`]: `body${hidden}\n` }, []));

    const result = await exec.handler({ command: 'grep -r body .' });

    expect(result.structuredContent?.stdout).toBe(
      `notes\\u{e0049}\\u{e0047}\\u{e004e}\\u{e004f}\\u{e0052}\\u{e0045}.md:body${hidden}\n`,
    );
  });

  test.each([
    "sed -i 's/absent/x/' data/latin1.csv",
    'cat data/latin1.csv',
    'head -c 10 data/latin1.csv',
    'wc -c data/latin1.csv',
  ])(
    'a text file that stops being UTF-8 past its head is refused by %j, named as not UTF-8 throughout and offered as a file to download',
    async (command) => {
      const bytes = new Uint8Array([...new Uint8Array(9000).fill(0x61), 0xe9, 0x0a]);
      const exec = registeredExec(
        memoryStore({}, [], {
          assets: {
            'data/latin1.csv': { byteLength: bytes.byteLength, bytes, contentType: 'text/csv' },
          },
        }),
      );

      const result = await exec.handler({ command });

      expect(result.structuredContent?.stdout).not.toContain('aaaa');
      expect(result.structuredContent?.filesRead).toEqual([
        expect.objectContaining({ path: '/brain/data/latin1.csv', type: 'text/csv' }),
      ]);
      const warning = result.structuredContent?.warnings?.[0]?.detail;
      expect(warning).toContain(
        'File /data/latin1.csv starts as text but is not valid UTF-8 throughout',
      );
      expect(warning).not.toContain('is binary');
      expect(result.structuredContent?.stderr).toContain(
        'not valid UTF-8 throughout, not readable as text',
      );
    },
  );

  test.each([
    ['jpeg', 'img/a.jpg', 'image/jpeg'],
    ['gif', 'img/a.gif', 'image/gif'],
    ['webp', 'img/a.webp', 'image/webp'],
  ])('a %s is attached too', async (_kind, path, type) => {
    const exec = registeredExec(memoryStore({}, [], { assets: { [path]: image(64, 2, type) } }));

    const result = await exec.handler({ command: `cat ${path}` });

    expect(blocksOf(result)).toEqual([
      { type: 'text', text: `Image /${path} (${type}, 64 bytes).` },
      { type: 'image', data: base64(imageBytes(64, 2)), mimeType: type },
    ]);
  });

  test('an image of exactly 100 KiB is attached and one byte more is not', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'img/edge.png': image(100 * KIB, 3),
          'img/over.png': image(100 * KIB + 1, 4),
        },
      }),
    );

    const result = await exec.handler({ command: 'cat img/edge.png img/over.png' });

    expect(blocksOf(result).filter((block) => block.type === 'image')).toEqual([
      { type: 'image', data: base64(imageBytes(100 * KIB, 3)), mimeType: 'image/png' },
    ]);
    expect(result.structuredContent?.filesRead).toEqual([
      { path: '/brain/img/edge.png', type: 'image/png', size: 100 * KIB },
      { path: '/brain/img/over.png', type: 'image/png', size: 100 * KIB + 1 },
    ]);
  });

  test('five named images attach the first four in the order the command names them', async () => {
    const names = ['e', 'b', 'd', 'a', 'c'].map((name) => `img/${name}.png`);
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: Object.fromEntries(names.map((name, index) => [name, image(16, index)])),
      }),
    );

    const result = await exec.handler({ command: `cat ${names.join(' ')}` });

    expect(
      blocksOf(result)
        .filter((block) => block.type === 'text')
        .map((block) => block.text),
    ).toEqual(names.slice(0, 4).map((name) => `Image /${name} (image/png, 16 bytes).`));
    expect(result.structuredContent?.filesRead).toHaveLength(5);
  });

  test('a PDF, an svg read as text and a file reached by a glob attach nothing', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'docs/brief.pdf': { byteLength: 10, bytes: imageBytes(10, 5) },
          'img/icon.svg': { byteLength: 6, content: '<svg/>' },
          'img/photo.png': image(10, 6),
        },
      }),
    );

    const result = await exec.handler({ command: 'cat docs/brief.pdf img/icon.svg img/*.png' });

    expect(result.content).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      stdout: '<svg/>',
      filesRead: [{ path: '/brain/docs/brief.pdf', type: 'application/pdf', size: 10 }],
    });
  });

  test('a command that wrote anything attaches no image', async () => {
    const exec = registeredExec(memoryStore({}, [], { assets: { 'img/logo.png': image(16, 7) } }));

    const result = await exec.handler({ command: 'echo note > note.md; cat img/logo.png' });

    expect(result.structuredContent).toMatchObject({
      wrote: [{ path: '/brain/note.md', op: 'create' }],
      filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 16 }],
    });
    expect(result.content).toHaveLength(1);
  });

  test('attachImages false attaches nothing and still lists the file', async () => {
    const exec = registeredExec(memoryStore({}, [], { assets: { 'img/logo.png': image(16, 8) } }));

    const result = await exec.handler({ command: 'cat img/logo.png', attachImages: false });

    expect(result.content).toHaveLength(1);
    expect(result.structuredContent?.filesRead).toEqual([
      { path: '/brain/img/logo.png', type: 'image/png', size: 16 },
    ]);
  });

  test('an image the store cannot serve is listed, not attached and named in a warning, and the command still answers', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: { 'img/logo.png': image(16, 9), 'img/ok.png': image(8, 10) },
        failingAssetBodyReads: ['img/logo.png'],
      }),
    );

    const result = await exec.handler({ command: 'cat img/logo.png img/ok.png' });

    expect(blocksOf(result)).toEqual([
      { type: 'text', text: 'Image /img/ok.png (image/png, 8 bytes).' },
      { type: 'image', data: base64(imageBytes(8, 10)), mimeType: 'image/png' },
    ]);
    expect(result.structuredContent?.filesRead).toHaveLength(2);
    expect(result.structuredContent?.error).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      warnings: [
        { code: 'file_binary_not_read', detail: expect.any(String) },
        {
          code: 'file_not_delivered',
          detail:
            'Delivering /img/logo.png failed, so its entry is missing a download link or an attached image. Run `cat` on it again to retry.',
        },
      ],
    });
  });
});

describe('every binary file a command names carries a download link', () => {
  test('images and other files alike get the link the brain minted for their stored bytes', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'img/logo.png': image(16, 11),
          'docs/brief.pdf': { byteLength: 10, bytes: imageBytes(10, 12) },
        },
      }),
      undefined,
      signedLinks,
    );

    const result = await exec.handler({
      command: 'cat img/logo.png docs/brief.pdf; echo x > x.md',
    });

    expect(result.structuredContent?.filesRead).toEqual([
      {
        path: '/brain/img/logo.png',
        type: 'image/png',
        size: 16,
        link: 'https://content.example.com/v1/assets/img/logo.png?name=img%2Flogo.png',
      },
      {
        path: '/brain/docs/brief.pdf',
        type: 'application/pdf',
        size: 10,
        link: 'https://content.example.com/v1/assets/docs/brief.pdf?name=docs%2Fbrief.pdf',
      },
    ]);
  });

  test('a link the brain cannot mint is left out and named in a warning, and the read still answers', async () => {
    const exec = registeredExec(
      memoryStore({}, [], { assets: { 'img/logo.png': image(16, 13) } }),
      undefined,
      {
        link: async () => {
          throw new Error('Service binding ASSET_LINKS is not configured.');
        },
      },
    );

    const result = await exec.handler({ command: 'cat img/logo.png' });

    expect(result.structuredContent?.filesRead).toEqual([
      { path: '/brain/img/logo.png', type: 'image/png', size: 16 },
    ]);
    expect(result.content.filter((block) => block.type === 'image')).toHaveLength(1);
    expect(result.structuredContent?.error).toBeUndefined();
    expect(result.structuredContent?.warnings?.map((warning) => warning.code)).toEqual([
      'file_binary_not_read',
      'file_not_delivered',
    ]);
    expect(result.structuredContent?.warnings?.[1]?.detail).toBe(
      'Delivering /img/logo.png failed, so its entry is missing a download link or an attached image. Run `cat` on it again to retry.',
    );
  });

  test('a link the brain declines to mint is named in a warning that promises no retry', async () => {
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: {
          'img/logo.png': image(16, 15),
          'docs/brief.pdf': { byteLength: 10, bytes: imageBytes(10, 16) },
        },
      }),
      undefined,
      { link: async () => undefined },
    );

    const result = await exec.handler({ command: 'cat img/logo.png docs/brief.pdf' });

    expect(result.structuredContent?.filesRead).toEqual([
      { path: '/brain/img/logo.png', type: 'image/png', size: 16 },
      { path: '/brain/docs/brief.pdf', type: 'application/pdf', size: 10 },
    ]);
    expect(result.content.filter((block) => block.type === 'image')).toHaveLength(1);
    expect(result.structuredContent?.warnings?.map((warning) => warning.code)).toEqual([
      'file_binary_not_read',
      'file_not_delivered',
    ]);
    const declined = result.structuredContent?.warnings?.[1]?.detail;
    expect(declined).toBe(
      'No download links could be made for /img/logo.png, /docs/brief.pdf, so their entries have none. Running the command again will not change that.',
    );
    expect(declined).not.toMatch(/retry/i);
  });

  test('a command naming more than 50 binary files lists the first 50, links only those and says how many it named', async () => {
    const names = Array.from({ length: 51 }, (_, index) => `docs/f${index}.pdf`);
    const minted: string[] = [];
    const exec = registeredExec(
      memoryStore({}, [], {
        assets: Object.fromEntries(
          names.map((name, index) => [name, { byteLength: 4, bytes: imageBytes(4, index) }]),
        ),
      }),
      undefined,
      {
        link: async (path, stored) => {
          minted.push(path);
          return signedLinks.link(path, stored);
        },
      },
    );

    const result = await exec.handler({ command: `cat ${names.join(' ')}` });

    const filesRead = result.structuredContent?.filesRead ?? [];
    expect(filesRead.map((entry) => entry.path)).toEqual(
      names.slice(0, 50).map((name) => `/brain/${name}`),
    );
    expect(minted).toEqual(names.slice(0, 50));
    expect(result.structuredContent?.warnings?.map((warning) => warning.code)).toEqual([
      'file_binary_not_read',
      'files_read_omitted',
    ]);
    expect(result.structuredContent?.warnings?.[1]?.detail).toBe(
      'This command named 51 binary files, and filesRead lists the first 50. Name the rest in another command.',
    );
  });
});

describe('a strict MCP client and exec results that carry files', () => {
  test('accepts a result with image blocks and links, and the attachImages input', async () => {
    const exec = registeredExec(
      memoryStore({}, [], { assets: { 'img/logo.png': image(16, 14) } }),
      undefined,
      signedLinks,
    );
    const args = { command: 'cat img/logo.png', attachImages: true };
    const validateInput = clientValidator(exec.inputSchema);
    expect(validateInput(args).valid).toBe(true);
    expect(validateInput({ ...args, attachImages: 'no' }).valid).toBe(false);

    const result = await exec.handler(args);

    expect(result.content.map((block) => block.type)).toEqual(['text', 'text', 'image']);
    const parsed = CallToolResultSchema.safeParse(result);
    expect(parsed.success, parsed.error?.message).toBe(true);
    const validation = clientValidator(exec.outputSchema)(result.structuredContent);
    expect(validation.valid, validation.errorMessage).toBe(true);
    expect(
      clientValidator(exec.outputSchema)({
        ...result.structuredContent,
        filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 16, bytes: 'iV' }],
      }).valid,
    ).toBe(false);
  });
});
