#!/usr/bin/env -S npx tsx

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtInComponents, firstParagraph } from '@inkeep/openknowledge-core';
import type { PropDefEnum } from '@inkeep/openknowledge-core/registry/types';
import { componentPropRows } from '../src/lib/component-type-table.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EMBED_EXAMPLE_SRC = 'https://openknowledge.ai/marketing-assets/ok-logo.png';
const EMBED_EXAMPLE_TITLE = 'OpenKnowledge logo from the marketing site';
const OUT_DIR = path.resolve(HERE, '../content/reference/components');

const PAGE_ORDER = [
  'Callout',
  'Accordion',
  'HtmlAlignBlock',
  'Tabs',
  'Math',
  'MermaidFence',
  'img',
  'video',
  'audio',
  'Pdf',
  'File',
  'Embed',
  'Excalidraw',
  'Mirror',
] as const;

const HAND_WRITTEN_PAGES = ['index'] as const;

const AUTHORING_NOTES: Partial<Record<string, string>> = {
  Accordion:
    'A click on the title opens or closes the accordion. To edit the title in place, double-click it: the whole title is selected, so typing replaces it. Press Enter or click away to keep the change, or press Escape to discard it. If you delete the whole title and press Enter or click away, the old title comes back, because an accordion always has a title.',
  Callout:
    'To edit a callout title in place, click it. On a collapsible callout, a click on the title opens or closes the callout instead, so double-click the title to edit it. Press Enter or click away to keep the change, or press Escape to discard it.',
  Excalidraw:
    "In the Properties panel, `src` suggests the `.excalidraw` boards in the brain. **New board** creates a board named after the page, in the page's folder (`plan.md` gives `plan-board.excalidraw`, then `plan-board-2.excalidraw` when that name is taken), sets `src` to it, and opens the new board. An Excalidraw block with no board offers **New board** and **Choose a board**, which opens the Properties panel.",
  File: "In the Properties panel, `src` lists the uploaded files in the brain and its text files that download, such as `.csv` and `.txt`. In a browser tab, **Download file** downloads only a file in the brain or an `http` or `https` address; for any other link, such as a `data:` or `file:` link, it shows **Couldn't download** instead. A file inserted from the slash menu is written as `![[file]]`. In its Properties panel, `target` lists the files that this form can show, so you can point the block at another file, and `alias` is the name that the block shows.",
  audio:
    'An embed written as `![[song.mp3]]` in its own paragraph, with a blank line between it and other text, has its own Properties panel. There, `target` lists the files that this form can show, so you can point the embed at another file, and `alias` is its title.',
  img: 'An embed written as `![[photo.png]]` in its own paragraph, with a blank line between it and other text, has its own Properties panel. There, `target` lists the files that this form can show, so you can point the embed at another file, and `alias` is its alt text.',
  video:
    'An embed written as `![[clip.mp4]]` in its own paragraph, with a blank line between it and other text, has its own Properties panel. There, `target` lists the files that this form can show, so you can point the embed at another file, and `alias` is its title.',
  MermaidFence:
    "If the brain has `.mmd` or `.mermaid` files, the source dialog shows **Copy from a file**. It copies a file's diagram into the block. A later edit to the file does not change the copy.",
  Mirror:
    'A Mirror Source inserted from the slash menu takes its name from the nearest heading above it, as a slug of at most 40 characters cut at a word: `## Pricing Plans` gives `pricing-plans`. With no heading above it the name is `source`, and `-1`, `-2` and so on are added when another Mirror Source in the doc already has that name. A Mirror with no source offers **Choose a source**, which opens the Properties panel. There, `src` lists the pages that hold a Mirror Source block and `name` lists the Mirror Source names in the chosen page. When the brain cannot tell which pages hold one, `src` lists every page. To use a page that is not listed, type its path in `src`. If that page has no Mirror Source block, **Open page** takes you to it, so you can add one.',
};

const COMPOSITION_CHILDREN: Partial<Record<string, string>> = {
  Tabs: 'Tab',
  Mirror: 'MirrorSource',
};

const COMPOSITION_CHILD_NAMES = new Set(Object.values(COMPOSITION_CHILDREN));

function slugOf(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

function exampleLanguage(meta: (typeof builtInComponents)[number], example: string): string {
  const tag = `<${meta.name}`;
  return example.startsWith(tag) && /^(?:[\s/>]|$)/.test(example.slice(tag.length)) ? 'mdx' : 'md';
}

function renderExample(meta: (typeof builtInComponents)[number]): string {
  const example = meta.example;
  if (example === undefined) throw new Error(`${meta.name} has no TSDoc @example`);
  const longestTicks = Math.max(0, ...(example.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = '`'.repeat(Math.max(3, longestTicks + 1));
  return `${fence}${exampleLanguage(meta, example)}\n${example}\n${fence}`;
}

function trimTrailingPeriod(value: string): string {
  return value.replace(/\.\s*$/, '');
}

function escapeMdxText(value: string): string {
  return value
    .split(/(`[^`]*`)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/</g, '&lt;').replace(/\{/g, '\\{').replace(/\}/g, '\\}'),
    )
    .join('');
}

function renderSlashSearch(meta: (typeof builtInComponents)[number], command: string): string {
  const terms = meta.searchTerms ?? [];
  const valueProps = (meta.props ?? []).filter(
    (prop): prop is PropDefEnum =>
      prop.type === 'enum' && prop.enumValues.every((value) => terms.includes(value)),
  );
  const values = new Set(valueProps.flatMap((prop) => prop.enumValues));
  const words = [
    ...terms
      .filter((term) => term !== command && !values.has(term) && !/\s/.test(term))
      .map((term) => `\`${term}\``),
    ...valueProps.map((prop) => `a \`${prop.name}\` value`),
  ];
  return words.length > 0 ? ` You can also search the slash menu for ${joinWithOr(words)}.` : '';
}

function joinWithOr(items: readonly string[]): string {
  const last = items.at(-1);
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${last}` : items.join('');
}

function renderTypeTable(name: string): string {
  return componentPropRows(name).length === 0
    ? '_No public props._'
    : `<ComponentTypeTable name=${JSON.stringify(name)} />`;
}

const PREVIEWS: Partial<Record<string, string>> = {
  Callout: `<ComponentPreview>
  <CalloutPreview type="tip">
    Save your work before you deploy.
  </CalloutPreview>
</ComponentPreview>`,
  Accordion: `<ComponentPreview>
  <AccordionPreview title="Show me the details" description="Click to expand" icon="lucide:BookOpen">
    Hidden body content.
  </AccordionPreview>
</ComponentPreview>`,
  Tabs: `<ComponentPreview>
  <TabsPreview>
    <TabPreview label="Install">
      <PublicInstall>

      Run \`npm install @inkeep/openknowledge\` to add the CLI to your project.

      </PublicInstall>
    </TabPreview>
    <TabPreview label="Configure">
      In \`.openknowledge/config.yml\`, set \`validation.links\` for broken link marks
      and \`content.attachmentFolderPath\` for new attachments.
    </TabPreview>
    <TabPreview label="Serve">
      \`openknowledge start\` boots the collaboration server and opens the editor.
    </TabPreview>
  </TabsPreview>
</ComponentPreview>`,
  Tab: `<ComponentPreview>
  <TabsPreview>
    <TabPreview label="A single Tab">
      Each <code>&lt;Tab&gt;</code> is one panel of a <code>&lt;Tabs&gt;</code>
      group. The <code>label</code> becomes the pill at the top; the body
      renders when the pill is active.
    </TabPreview>
    <TabPreview label="Second panel">
      Switch between panels without losing scroll — the parent tracks which
      one is active client-side.
    </TabPreview>
  </TabsPreview>
</ComponentPreview>`,
  Math: `<ComponentPreview>
  <MathPreview formula="c = \\pm\\sqrt{a^2 + b^2}" />
</ComponentPreview>`,
  MermaidFence: `<ComponentPreview>
  <Mermaid chart={\`graph LR
  A[Start] --> B[End]\`} />
</ComponentPreview>`,
  img: `<ComponentPreview>
  <ImgPreview
    src="https://images.unsplash.com/photo-1441974231531-c6227db76b6e?auto=format&fit=crop&w=800&q=80"
    alt="Forest at sunrise"
    caption="A photo from Unsplash — click to zoom in the app."
  />
</ComponentPreview>`,
  video: `<ComponentPreview>
  <VideoPreview
    src="https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4"
    controls
  />
</ComponentPreview>`,
  audio: `<ComponentPreview>
  <AudioPreview
    src="https://actions.google.com/sounds/v1/alarms/beep_short.ogg"
    controls
  />
</ComponentPreview>`,
  Pdf: `<ComponentPreview>
  <PdfPreview src="https://mozilla.github.io/pdf.js/web/compressed.tracemonkey-pldi-09.pdf" />
</ComponentPreview>`,
  File: `<ComponentPreview>
  <FilePreview name="quarterly-report.pdf" size="124 KB" />
</ComponentPreview>`,
  Embed: `<ComponentPreview>
  <EmbedPreview
    src="${EMBED_EXAMPLE_SRC}"
    title="${EMBED_EXAMPLE_TITLE}"
  />
</ComponentPreview>`,
  Mirror: `<ComponentPreview>
  <MirrorPreview src="specs/architecture" name="overview-diagram">
    This body renders live from wherever the \`<MirrorSource name="overview-diagram">\`
    with a matching name lives — edits there ripple here without a copy step.
  </MirrorPreview>
</ComponentPreview>`,
  MirrorSource: `<ComponentPreview>
  <MirrorSourcePreview name="overview-diagram">
    The canonical content this block owns. Every \`<Mirror>\` that references
    this name anywhere in the brain reads from here.
  </MirrorSourcePreview>
</ComponentPreview>`,
};

function renderPage(
  meta: (typeof builtInComponents)[number],
  byName: Map<string, (typeof builtInComponents)[number]>,
): string {
  const title = meta.displayName ?? meta.name;
  const rawDescription = meta.description ?? `${title} component`;
  const frontmatterDescription = trimTrailingPeriod(
    firstParagraph(rawDescription).replace(/\s+/g, ' ').trim(),
  );
  const detail = rawDescription
    .split('\n\n')
    .slice(1)
    .map((paragraph) => escapeMdxText(paragraph.trim()))
    .filter(Boolean)
    .join('\n\n');
  const detailBlock = detail ? `${detail}\n\n` : '';
  const keywords = meta.searchTerms?.slice(0, 12).join(', ') ?? '';
  const example = renderExample(meta);
  const propsTable = renderTypeTable(meta.name);

  const preview = PREVIEWS[meta.name];
  const previewBlock = preview ? `${preview}\n\n` : '';

  const childName = COMPOSITION_CHILDREN[meta.name];
  const childMeta = childName ? byName.get(childName) : undefined;
  const childBlock = childMeta ? renderChildSection(childMeta) : '';

  const command = (meta.searchTerms?.[0] ?? meta.name).toLowerCase();
  const exampleIsMarkdown = meta.example !== undefined && !meta.example.startsWith('<');
  const tagNote = exampleIsMarkdown
    ? ` For tag-specific options, use the \`<${meta.name}>\` form in source mode.`
    : '';
  const slashSearch = renderSlashSearch(meta, command);
  const authoringInstructions =
    meta.name === 'MermaidFence'
      ? `Type \`/mermaid\` and enter the diagram in the source dialog, or write a \`mermaid\` code fence in source mode.${slashSearch}`
      : `Type \`/${command}\` in the editor or write the block in source mode.${slashSearch} To see which fields you can edit, select the block and click its properties button at the top right. The fields depend on the syntax and source.${tagNote}`;

  const authoringNote = AUTHORING_NOTES[meta.name];
  const authoringNoteBlock = authoringNote ? `\n${authoringNote}\n` : '';

  return `---
title: ${JSON.stringify(title)}
description: ${JSON.stringify(frontmatterDescription)}${keywords ? `\nkeywords: ${JSON.stringify(keywords)}` : ''}
---

${detailBlock}## Example

${previewBlock}${example}

## Props

${propsTable}

${childBlock}## Author it

${authoringInstructions}
${authoringNoteBlock}`;
}

function renderChildSection(child: (typeof builtInComponents)[number]): string {
  const title = child.displayName ?? child.name;
  const rawDescription = child.description ?? `${title} component`;
  const description = escapeMdxText(`${trimTrailingPeriod(rawDescription)}.`);
  const example = renderExample(child);
  const propsTable = renderTypeTable(child.name);
  const preview = PREVIEWS[child.name];
  const previewBlock = preview ? `${preview}\n\n` : '';
  return `## Also: \`<${child.name}>\`

${description}

${previewBlock}${example}

${propsTable}

`;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });

  const canonical = builtInComponents.filter((c) => c.surface === 'canonical' && c.name !== '*');
  const byName = new Map(canonical.map((c) => [c.name, c] as const));

  const pagesInOrder: string[] = [];
  for (const name of PAGE_ORDER) {
    const meta = byName.get(name);
    if (!meta) {
      console.warn(
        `[generate-component-docs] canonical name "${name}" not found in registry — skipping`,
      );
      continue;
    }
    const slug = slugOf(name);
    const filePath = path.join(OUT_DIR, `${slug}.mdx`);
    await writeFile(filePath, renderPage(meta, byName));
    pagesInOrder.push(slug);
    console.log(`wrote ${path.relative(process.cwd(), filePath)}`);
  }

  for (const meta of canonical) {
    if ((PAGE_ORDER as readonly string[]).includes(meta.name)) continue;
    if (COMPOSITION_CHILD_NAMES.has(meta.name)) continue;
    const slug = slugOf(meta.name);
    const filePath = path.join(OUT_DIR, `${slug}.mdx`);
    await writeFile(filePath, renderPage(meta, byName));
    pagesInOrder.push(slug);
    console.warn(
      `[generate-component-docs] canonical "${meta.name}" is not in PAGE_ORDER — appended at end`,
    );
  }

  const meta = {
    title: 'Components',
    icon: 'LuBlocks',
    pages: [...HAND_WRITTEN_PAGES, ...pagesInOrder],
  };
  await writeFile(path.join(OUT_DIR, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), path.join(OUT_DIR, 'meta.json'))}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
