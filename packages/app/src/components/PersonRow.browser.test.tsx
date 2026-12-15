import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, commands } from 'vitest/browser';
import { PendingPersonAvatar } from './PersonRow';

let stylesheet: HTMLStyleElement | undefined;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  await document.fonts.load('500 11px "Inter Variable"');
});

afterAll(() => stylesheet?.remove());

afterEach(cleanup);

async function fontsThatDrew(element: HTMLElement) {
  const session = cdp();
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const witness = crypto.randomUUID();
  element.setAttribute('data-font-witness', witness);
  onTestFinished(() => element.removeAttribute('data-font-witness'));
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
  const { nodeId } = await session.send('DOM.querySelector', {
    nodeId: testDocument.nodeId,
    selector: `[data-font-witness="${witness}"]`,
  });
  const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
  return fonts.map(({ familyName, isCustomFont }) => ({ familyName, isCustomFont }));
}

function capsOffsetFromCircleCenter(initials: HTMLElement): number {
  const circle = initials.getBoundingClientRect();
  const style = getComputedStyle(initials);
  const range = document.createRange();
  range.selectNodeContents(initials);
  const textBox = range.getBoundingClientRect();
  const context = document.createElement('canvas').getContext('2d');
  if (context === null) throw new Error('no 2d canvas context');
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const metrics = context.measureText(initials.textContent ?? '');
  const baseline = textBox.top + metrics.fontBoundingBoxAscent;
  const inkCenter =
    baseline + (metrics.actualBoundingBoxDescent - metrics.actualBoundingBoxAscent) / 2;
  return inkCenter - (circle.top + circle.height / 2);
}

describe('a pending person avatar', () => {
  test.each([
    ['a body-text row', 'text-sm'],
    ['a tall row', 'text-xs leading-6'],
  ])('centers the initials vertically in the circle inside %s', async (_, rowClass) => {
    render(
      <div className={`flex ${rowClass}`}>
        <PendingPersonAvatar email="dana.moss@example.test" />
      </div>,
    );

    const initials = screen.getByText('DM');
    const offset = capsOffsetFromCircleCenter(initials);
    expect(await fontsThatDrew(initials)).toEqual([{ familyName: 'Inter', isCustomFont: true }]);
    expect(Math.abs(offset)).toBeLessThan(0.25);
  });
});
