import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createResidentHeapMeter,
  estimatedResidentHeapBytes,
  grownResidentHeapBytes,
  loadingHeapBytes,
  residentShape,
} from './resident-heap-estimate.ts';

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function element(name: string, children: Y.XmlElement[]): Y.XmlElement {
  const node = new Y.XmlElement(name);
  node.insert(0, children);
  return node;
}

function pageOf(blocks: Y.XmlElement[], source: string): Y.Doc {
  const document = new Y.Doc();
  document.transact(() => {
    document.getXmlFragment('default').insert(0, blocks);
    document.getText('source').insert(0, source);
  });
  return document;
}

const tableSource = '| a | b |\n|---|---|\n| c | d |\n';
const proseSource = 'x'.repeat(tableSource.length);

function tablePage(): Y.Doc {
  const cell = (text: string) => element('tableCell', [paragraph(text)]);
  return pageOf(
    [
      element('table', [
        element('tableRow', [cell('a'), cell('b')]),
        element('tableRow', [cell('c'), cell('d')]),
      ]),
    ],
    tableSource,
  );
}

test('a page shape counts element items, other items, and source bytes', () => {
  expect(residentShape(pageOf([paragraph('ab')], 'ab\n'))).toStrictEqual({
    elements: 2,
    otherItems: 2,
    sourceBytes: 3,
  });
});

test('source bytes are UTF-8 bytes, not UTF-16 units', () => {
  expect(residentShape(pageOf([], 'é€\n')).sourceBytes).toBe(6);
});

test('the estimate applies the calibrated coefficients to a shape', () => {
  expect(estimatedResidentHeapBytes({ elements: 2, otherItems: 2, sourceBytes: 3 })).toBe(528_189);
  expect(
    estimatedResidentHeapBytes({ elements: 1_000, otherItems: 10_000, sourceBytes: 100_000 }),
  ).toBe(2_984_907);
});

test('a loading page is charged the fixed per-page cost plus twice its stored bytes', () => {
  expect(loadingHeapBytes(0)).toBe(527_107);
  expect(loadingHeapBytes(90_000)).toBe(707_107);
  expect(loadingHeapBytes(1_900_000)).toBe(4_327_107);
});

test('a dense table is charged more than prose with the same source bytes', () => {
  const table = residentShape(tablePage());
  const prose = residentShape(pageOf([paragraph(proseSource)], proseSource));

  expect(table).toStrictEqual({ elements: 15, otherItems: 5, sourceBytes: 30 });
  expect(prose).toStrictEqual({ elements: 2, otherItems: 2, sourceBytes: 30 });
  expect(estimatedResidentHeapBytes(table)).toBe(533_981);
  expect(estimatedResidentHeapBytes(prose)).toBe(528_394);
  expect(estimatedResidentHeapBytes(table)).toBeGreaterThan(estimatedResidentHeapBytes(prose));
});

test('deleted items still count, since a page keeps them resident', () => {
  const document = pageOf([paragraph('ab')], 'ab\n');
  document.getText('source').delete(1, 1);

  expect(residentShape(document)).toStrictEqual({ elements: 2, otherItems: 4, sourceBytes: 2 });
});

test('the meter returns the same estimate until the page changes, then recounts', () => {
  const document = pageOf([paragraph('ab')], 'ab\n');
  const meter = createResidentHeapMeter();

  const first = meter(document);
  expect(first).toStrictEqual({ elements: 2, otherItems: 2, sourceBytes: 3, heapBytes: 528_189 });
  expect(meter(document)).toBe(first);

  document.transact(() => {
    document.getXmlFragment('default').insert(1, [paragraph('cd')]);
    document.getText('source').insert(3, '\ncd\n');
  });

  expect(meter(document)).toStrictEqual({
    elements: 4,
    otherItems: 4,
    sourceBytes: 7,
    heapBytes: 529_279,
  });
});

test('growth keeps the page shape and charges the grown source bytes', () => {
  const current = { elements: 15, otherItems: 5, sourceBytes: 30 };
  expect(grownResidentHeapBytes(current, 30)).toBe(533_981);
  expect(grownResidentHeapBytes(current, 1_030)).toBe(541_561);
  expect(grownResidentHeapBytes({ elements: 2, otherItems: 2, sourceBytes: 0 }, 300_000)).toBe(
    2_802_167,
  );
});
