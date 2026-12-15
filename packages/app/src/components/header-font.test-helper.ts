import { expect, onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export interface HeaderFont {
  readonly family: string;
  readonly file: URL;
  readonly script: RegExp;
  readonly unicodeRange: string;
}

export const BENGALI_HEADER_FONT: HeaderFont = {
  family: 'Noto Sans Bengali',
  file: new URL('./__fixtures__/header-test-fonts/NotoSansBengali-Regular.otf', import.meta.url),
  script: /\p{Script=Bengali}/u,
  unicodeRange: 'U+0980-09FF',
};

export const ARABIC_HEADER_FONT: HeaderFont = {
  family: 'Noto Sans Arabic',
  file: new URL('./__fixtures__/header-test-fonts/NotoSansArabic-Regular.otf', import.meta.url),
  script: /\p{Script=Arabic}/u,
  unicodeRange: 'U+0600-06FF',
};

export async function loadHeaderFont(font: HeaderFont) {
  const face = new FontFace('Inter Variable', `url("${font.file}")`, {
    unicodeRange: font.unicodeRange,
    weight: '100 900',
  });
  await face.load();
  document.fonts.add(face);
  onTestFinished(() => {
    document.fonts.delete(face);
  });
}

export async function platformFontsOf(elements: readonly Element[]) {
  const session = cdp();
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  for (const [index, element] of elements.entries())
    element.setAttribute('data-font-witness', String(index));
  try {
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    function findDocument(node: typeof root): typeof root | undefined {
      if (node.documentURL === window.location.href) return node;
      for (const child of node.children ?? []) {
        const match = findDocument(child);
        if (match !== undefined) return match;
      }
      if (node.contentDocument !== undefined) return findDocument(node.contentDocument);
    }

    const testDocument = findDocument(root);
    if (testDocument === undefined) throw new Error('Chromium has no document for this test frame');
    const readings = [];
    for (const [index, element] of elements.entries()) {
      const { nodeId } = await session.send('DOM.querySelector', {
        nodeId: testDocument.nodeId,
        selector: `[data-font-witness="${index}"]`,
      });
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
      readings.push({ element, fonts });
    }
    return readings;
  } finally {
    for (const element of elements) element.removeAttribute('data-font-witness');
  }
}

export async function expectHeaderFont(font: HeaderFont, menuLabels: readonly Element[]) {
  const labels = menuLabels.filter((element) => font.script.test(element.textContent ?? ''));
  expect(labels.length, `visible ${font.family} header labels`).toBeGreaterThan(0);
  const readings = [];
  for (const { element: label, fonts } of await platformFontsOf(labels)) {
    expect(
      fonts.some(({ familyName, glyphCount }) => familyName === font.family && glyphCount > 0) &&
        fonts.every(({ isCustomFont }) => isCustomFont),
      `${label.textContent} must draw with ${font.family}. Font stack: ${getComputedStyle(label).fontFamily}. Chromium reported ${JSON.stringify(fonts)}`,
    ).toBe(true);
    const text = document.createRange();
    text.selectNodeContents(label);
    readings.push({
      label: label.textContent,
      textWidth: text.getBoundingClientRect().width,
      controlWidth: label.getBoundingClientRect().width,
    });
  }
  return readings;
}
