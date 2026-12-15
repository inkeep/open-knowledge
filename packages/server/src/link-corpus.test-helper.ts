export type CorpusMutation =
  | { readonly kind: 'write-page'; readonly name: string; readonly markdown: string }
  | { readonly kind: 'delete-page'; readonly name: string }
  | { readonly kind: 'rename-page'; readonly from: string; readonly to: string }
  | { readonly kind: 'move-folder'; readonly from: string; readonly to: string }
  | { readonly kind: 'upload-file'; readonly path: string }
  | { readonly kind: 'delete-file'; readonly path: string };

interface CorpusStep {
  readonly label: string;
  readonly mutations: readonly CorpusMutation[];
}

export interface LinkCorpus {
  readonly seed: readonly CorpusMutation[];
  readonly steps: readonly CorpusStep[];
}

const SKILL_ROOT = '.openknowledge/skills';

function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function generateLinkCorpus(options: {
  readonly seed: number;
  readonly areas: number;
  readonly pagesPerArea: number;
}): LinkCorpus {
  const random = randomSource(options.seed);
  const pick = (count: number) => Math.floor(random() * count);
  const area = (index: number) => `area-${index}`;
  const anyArea = () => area(pick(options.areas));
  const anyPage = () => `page-${pick(options.pagesPerArea + 2)}`;

  const pageNames: string[] = [];
  for (let a = 0; a < options.areas; a++) {
    for (let p = 0; p < options.pagesPerArea; p++) pageNames.push(`${area(a)}/page-${p}.md`);
    pageNames.push(`${area(a)}/notes-${a % 2}.md`, `${area(a)}/deep/page-${a}.md`);
    if (a % 2 === 0) pageNames.push(`${area(a)}/index.md`);
    if (a % 3 === 1) pageNames.push(`${area(a)}/${area(a)}.md`);
  }
  pageNames.push('home.md', 'notes-0.md');

  const linkLine = (): string => {
    const target = `${anyArea()}/${anyPage()}`;
    switch (pick(26)) {
      case 0:
        return `See [[${target}]] for context.`;
      case 1:
        return `Read [[${anyPage()}]] first.`;
      case 2:
        return `Compare [[notes-${pick(2)}]].`;
      case 3:
        return `Browse [[${anyArea()}]] next.`;
      case 4:
        return `The [[${target.replace('area', 'Area').replace('page-', 'Page ')}]] spelling.`;
      case 5:
        return `Suffix [[${target}.md]] form.`;
      case 6:
        return `Planned [[${anyArea()}/future-${pick(3)}]] page.`;
      case 7:
        return `Unwritten [[future-${pick(3)}]] note.`;
      case 8:
        return `Jump to [[${target}#Details-${pick(3)}|the details]].`;
      case 9:
        return `Use the [[${SKILL_ROOT}/helper/SKILL]] skill.`;
      case 10:
        return `![[pic-${pick(3)}.png]]`;
      case 11:
        return `Visit [[https://example.com/w-${pick(4)}|wiki site ${pick(3)}]] now.`;
      case 12:
        return `Root [link](/${target}.md) here.`;
      case 13:
        return `Up [link](../${target}.md) here.`;
      case 14:
        return `Near [sibling](${anyPage()}.md) here.`;
      case 15:
        return `Down [deep](./deep/page-${pick(options.areas)}.md) here.`;
      case 16:
        return `Broken [gone](missing-${pick(3)}.md) here.`;
      case 17:
        return 'Build with [make](Makefile) here.';
      case 18:
        return 'Changes in [log](/CHANGELOG) here.';
      case 19: {
        const label = `r${pick(9)}`;
        return `Cited [by ref][${label}] here.\n\n[${label}]: /${target}.md`;
      }
      case 20:
        return `![picture](media/pic-${pick(3)}.png)`;
      case 21:
        return `External [site ${pick(3)}](https://example.com/m-${pick(4)}) here.`;
      case 22:
        return '<Excalidraw src="./diagram.excalidraw" />';
      case 23:
        return `<Mirror src="${target}" />`;
      case 24:
        return `Tagged #topic-${pick(4)} inline.`;
      default:
        return 'Plain prose.';
    }
  };

  const pageMarkdown = (name: string): string => {
    const lines = pick(4) === 0 ? [] : [`# ${name}`, ''];
    const linkCount = 3 + pick(8);
    for (let i = 0; i < linkCount; i++) lines.push(linkLine(), '');
    return `---\ntags: [topic-${pick(4)}, topic-${pick(4)}/sub-${pick(3)}]\n---\n${lines.join('\n')}`;
  };

  const files: string[] = ['CHANGELOG'];
  for (let a = 0; a < options.areas; a++) {
    files.push(`${area(a)}/media/pic-${a % 3}.png`);
    if (a % 2 === 0) files.push(`${area(a)}/Makefile`, `${area(a)}/diagram.excalidraw`);
  }

  const seed: CorpusMutation[] = [
    ...files.map((path) => ({ kind: 'upload-file' as const, path })),
    ...pageNames.map((name) => ({
      kind: 'write-page' as const,
      name,
      markdown: pageMarkdown(name),
    })),
    {
      kind: 'write-page',
      name: `${area(1)}/probe.md`,
      markdown: [
        '# Probe',
        '',
        `[[page-1]] and [[${area(1)}/future-1]] and [[future-1]] and [[${area(1)}]].`,
        '',
        `[[Area-2/Page 2]] and [[${area(1)}/page-1]] and [make](Makefile).`,
        '',
        `[[${SKILL_ROOT}/helper/references/usage]] and [moved](../${area(2)}/page-0.md).`,
        '',
        `[[${area(3).replace('area', 'Area')}/Deep]] names a folder in another case.`,
        '',
      ].join('\n'),
    },
    { kind: 'write-page', name: `${area(1)}/plain.md`, markdown: 'No heading here.\n' },
    {
      kind: 'write-page',
      name: `${area(0)}/drawing.md`,
      markdown: '# Drawing\n\n<Excalidraw src="./diagram.excalidraw" />\n',
    },
    {
      kind: 'write-page',
      name: `${area(3)}/spaced.md`,
      markdown: `# Spaced\n\nSee [[${area(1)} .md]] here.\n`,
    },
    { kind: 'write-page', name: '__system__', markdown: '# System\n\n[[home]]\n' },
    {
      kind: 'write-page',
      name: '__skill__/global/helper',
      markdown: '# Global helper\n\n[[home]] and /writer\n',
    },
    { kind: 'write-page', name: `${area(3)}/\uFF01x.md`, markdown: '# Fullwidth\n' },
    { kind: 'write-page', name: `${area(3)}/\u{1F600}x.md`, markdown: '# Emoji\n' },
    { kind: 'write-page', name: `${area(3)}/cafe\u0301.md`, markdown: '# Cafe\n' },
    { kind: 'write-page', name: `${area(0)}/chart.png.md`, markdown: '# Chart page\n' },
    {
      kind: 'write-page',
      name: `${area(0)}/probe.md`,
      markdown: `# Probe\n\n[make](Makefile) and [[${area(0)}]] and [[${area(0)}/page-2]].\n\n![[chart.png]] and [[${area(1)}/plain]].\n\n[[x]] and [[${area(3)}/caf\u00e9]] and [[__system__]] and [[__skill__/global/helper]].\n`,
    },
    {
      kind: 'write-page',
      name: `${area(4)}/externals.md`,
      markdown: [
        '# Externals',
        '',
        'First [early label](https://example.com/dup) mention.',
        '',
        'Second [late label](https://example.com/dup) mention.',
        '',
        'Wiki [[https://example.com/wdup|wiki first]] here.',
        '',
        'Again [[https://example.com/wdup|wiki second]] there.',
        '',
        'Both [[https://example.com/mixed|wiki form]] and [md form](https://example.com/mixed).',
        '',
      ].join('\n'),
    },
    {
      kind: 'write-page',
      name: `${area(0)}/externals.md`,
      markdown: '# Other\n\nShared [other label](https://example.com/dup) mention.\n',
    },
    {
      kind: 'write-page',
      name: `${area(2)}/probe.md`,
      markdown: `# Probe\n\n[out](../${area(1)}/probe.md) and [in](page-1.md) and [[${area(2)}/page-0]].\n`,
    },
    {
      kind: 'write-page',
      name: `${SKILL_ROOT}/helper/SKILL.md`,
      markdown: '# Helper\n\nSee [usage](references/usage.md) and [[references/usage]].\n',
    },
    {
      kind: 'write-page',
      name: `${SKILL_ROOT}/helper/references/usage.md`,
      markdown: `# Usage\n\nBack to [[${area(0)}/page-0]].\n`,
    },
    {
      kind: 'write-page',
      name: `${SKILL_ROOT}/writer/SKILL.md`,
      markdown: '# Writer\n\nCall /helper before writing.\n',
    },
  ];

  const steps: CorpusStep[] = [
    {
      label: 'create a basename winner',
      mutations: [{ kind: 'write-page', name: 'aaa/page-1.md', markdown: '# Early\n' }],
    },
    {
      label: 'create a dead target',
      mutations: [
        { kind: 'write-page', name: `${area(1)}/future-1.md`, markdown: '# Future\n\n[[home]]\n' },
      ],
    },
    {
      label: 'create a folder index',
      mutations: [{ kind: 'write-page', name: `${area(1)}/index.md`, markdown: '# Index\n' }],
    },
    {
      label: 'create a slug twin',
      mutations: [{ kind: 'write-page', name: `${area(2)}/Page-2.md`, markdown: '# Twin\n' }],
    },
    {
      label: 'rename a page',
      mutations: [
        { kind: 'rename-page', from: `${area(1)}/page-1.md`, to: `${area(3)}/moved-1.md` },
      ],
    },
    {
      label: 'rename a page without a heading',
      mutations: [
        { kind: 'rename-page', from: `${area(1)}/plain.md`, to: `${area(4)}/plain-moved.md` },
      ],
    },
    {
      label: 'edit a page',
      mutations: [{ kind: 'write-page', name: 'home.md', markdown: pageMarkdown('home.md') }],
    },
    {
      label: 'delete a page',
      mutations: [{ kind: 'delete-page', name: `${area(0)}/page-2.md` }],
    },
    {
      label: 'restore a page',
      mutations: [
        {
          kind: 'write-page',
          name: `${area(0)}/page-2.md`,
          markdown: pageMarkdown(`${area(0)}/page-2.md`),
        },
      ],
    },
    {
      label: 'upload a linked file',
      mutations: [{ kind: 'upload-file', path: `${area(1)}/Makefile` }],
    },
    {
      label: 'delete a linked file',
      mutations: [{ kind: 'delete-file', path: `${area(0)}/Makefile` }],
    },
    {
      label: 'move a folder',
      mutations: [{ kind: 'move-folder', from: area(2), to: `zone/${area(2)}` }],
    },
    {
      label: 'delete a folder index',
      mutations: [{ kind: 'delete-page', name: `${area(0)}/index.md` }],
    },
    {
      label: 'rename a skill reference',
      mutations: [
        {
          kind: 'rename-page',
          from: `${SKILL_ROOT}/helper/references/usage.md`,
          to: `${SKILL_ROOT}/helper/references/guide.md`,
        },
      ],
    },
    {
      label: 'create a folder index named in another case',
      mutations: [{ kind: 'write-page', name: `${area(3)}/deep/index.md`, markdown: '# Deep\n' }],
    },
    {
      label: 'create a flat page that slugs like a folder index',
      mutations: [{ kind: 'write-page', name: `${area(3)}-deep-index.md`, markdown: '# Twin\n' }],
    },
    {
      label: 'duplicate a page',
      mutations: [
        {
          kind: 'write-page',
          name: `${area(3)}/page-0-copy.md`,
          markdown: pageMarkdown(`${area(3)}/page-0.md`),
        },
      ],
    },
  ];
  return { seed, steps };
}

function underFolder(path: string, folder: string): boolean {
  return path.startsWith(`${folder}/`);
}

function movedPath(path: string, from: string, to: string): string {
  return `${to}${path.slice(from.length)}`;
}

export type ExpandedMutation = Exclude<CorpusMutation, { readonly kind: 'move-folder' }>;

export function expandMoves(
  mutation: CorpusMutation,
  pages: Iterable<string>,
  files: Iterable<string>,
): ExpandedMutation[] {
  if (mutation.kind !== 'move-folder') return [mutation];
  const { from, to } = mutation;
  return [
    ...[...pages]
      .filter((name) => underFolder(name, from))
      .map((name) => ({ kind: 'rename-page' as const, from: name, to: movedPath(name, from, to) })),
    ...[...files]
      .filter((path) => underFolder(path, from))
      .flatMap((path) => [
        { kind: 'delete-file' as const, path },
        { kind: 'upload-file' as const, path: movedPath(path, from, to) },
      ]),
  ];
}

export function parentFolders(path: string): string[] {
  const folders: string[] = [];
  for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
    folders.push(path.slice(0, slash));
  return folders;
}
