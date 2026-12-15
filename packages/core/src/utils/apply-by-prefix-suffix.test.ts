import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyByPrefixSuffix } from './apply-by-prefix-suffix.ts';

function setup(initial: string): Y.Text {
  const doc = new Y.Doc();
  const ytext = doc.getText('test');
  if (initial) ytext.insert(0, initial);
  return ytext;
}

describe('applyByPrefixSuffix', () => {
  test('identity — no change when currentText === newText', () => {
    const ytext = setup('hello world');
    applyByPrefixSuffix(ytext, 'hello world', 'hello world');
    expect(ytext.toString()).toBe('hello world');
  });

  test('pure append', () => {
    const ytext = setup('hello');
    applyByPrefixSuffix(ytext, 'hello', 'hello world');
    expect(ytext.toString()).toBe('hello world');
  });

  test('pure prepend', () => {
    const ytext = setup('world');
    applyByPrefixSuffix(ytext, 'world', 'hello world');
    expect(ytext.toString()).toBe('hello world');
  });

  test('middle replacement — outer prefix/suffix preserved', () => {
    const ytext = setup('hello cruel world');
    applyByPrefixSuffix(ytext, 'hello cruel world', 'hello kind world');
    expect(ytext.toString()).toBe('hello kind world');
  });

  test('full wholesale replace — no common prefix/suffix', () => {
    const ytext = setup('abc');
    applyByPrefixSuffix(ytext, 'abc', 'xyz');
    expect(ytext.toString()).toBe('xyz');
  });

  test('empty to nonempty', () => {
    const ytext = setup('');
    applyByPrefixSuffix(ytext, '', 'hello');
    expect(ytext.toString()).toBe('hello');
  });

  test('nonempty to empty', () => {
    const ytext = setup('hello');
    applyByPrefixSuffix(ytext, 'hello', '');
    expect(ytext.toString()).toBe('');
  });

  test('Unicode BMP boundary — 3-byte UTF-8 / 1-unit UTF-16 chars', () => {
    const ytext = setup('café日本語');
    applyByPrefixSuffix(ytext, 'café日本語', 'café中文字');
    expect(ytext.toString()).toBe('café中文字');
  });

  test('supplementary-plane boundary — surrogate pairs at prefix/suffix boundary', () => {
    const ytext = setup('hello🚀world');
    applyByPrefixSuffix(ytext, 'hello🚀world', 'hello🌍world');
    expect(ytext.toString()).toBe('hello🌍world');
  });

  test('supplementary-plane replacement never splits a shared high surrogate', () => {
    const ytext = setup('hello😀world');
    const deltas: unknown[] = [];
    ytext.observe((event) => deltas.push(event.delta));
    applyByPrefixSuffix(ytext, 'hello😀world', 'hello😁world');
    expect(ytext.toString()).toBe('hello😁world');
    expect(deltas).toEqual([
      [{ retain: 5 }, { delete: 2 }],
      [{ retain: 5 }, { insert: '😁' }],
    ]);
  });

  test('supplementary-plane at prefix end', () => {
    const ytext = setup('🚀abc');
    applyByPrefixSuffix(ytext, '🚀abc', '🚀xyz');
    expect(ytext.toString()).toBe('🚀xyz');
  });

  test('supplementary-plane at suffix start', () => {
    const ytext = setup('abc🚀');
    applyByPrefixSuffix(ytext, 'abc🚀', 'xyz🚀');
    expect(ytext.toString()).toBe('xyz🚀');
  });
});
