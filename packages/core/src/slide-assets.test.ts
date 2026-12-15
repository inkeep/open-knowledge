import { expect, test } from 'vitest';
import { slideImageReferences } from './slide-assets.ts';

test('extracts image references and source offsets without interpreting code, math or frontmatter as images', () => {
  const content =
    '---\ntitle: "![Title](title.png)"\n---\n![Direct](direct.png)\n\n![Alias][pic]\n\n[pic]: alias.png\n\n$![Math](math.png)$\n\n```md\n![Code](code.png)\n```\n';
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual(['direct.png', 'alias.png']);
  expect(images.map((image) => content.slice(image.start, image.end))).toEqual([
    '![Direct](direct.png)',
    '![Alias][pic]',
  ]);
  expect(slideImageReferences('![Missing][nope]')).toEqual([]);
});

test('reference images preserve the first definition and its title', () => {
  const content = '![Caption][pic]\n\n[pic]: first.png "Image title"\n[pic]: second.png\n';
  expect(slideImageReferences(content)).toMatchObject([
    { href: 'first.png', title: 'Image title', alt: 'Caption' },
  ]);
});

test('table pipes split cells before code exemptions, matching the supported renderer', () => {
  const content =
    '| A | B | C | D |\n| --- | --- | --- | --- |\n| `x | ![Image](table.png) ` | y | z |';
  const images = slideImageReferences(content);
  expect(images.map((image) => image.href)).toEqual(['table.png']);
  expect(content.slice(images[0]?.start, images[0]?.end)).toBe('![Image](table.png)');
  expect(
    slideImageReferences('| A | B |\n| --- | --- |\n| `x \\| ![Image](table.png)` | y |'),
  ).toEqual([]);
});
