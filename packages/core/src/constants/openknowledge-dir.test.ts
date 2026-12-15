import { describe, expect, test } from 'vitest';
import {
  isReservedConfigSegment,
  OPENKNOWLEDGE_BRAIN_MARKER,
  OPENKNOWLEDGE_DIR,
  RESERVED_CONFIG_SEGMENTS,
  RETIRED_CONFIG_DIR,
} from './openknowledge-dir.ts';

describe('config dir names', () => {
  test('the config dir is .openknowledge and the retired one is .ok', () => {
    expect(OPENKNOWLEDGE_DIR).toBe('.openknowledge');
    expect(RETIRED_CONFIG_DIR).toBe('.ok');
  });

  test('the project marker is the config file inside the config dir', () => {
    expect(OPENKNOWLEDGE_BRAIN_MARKER).toBe('.openknowledge/config.yml');
  });
});

describe('isReservedConfigSegment', () => {
  test('reserves the current config dir name and both retired ones', () => {
    expect(RESERVED_CONFIG_SEGMENTS).toEqual(['.openknowledge', '.open-knowledge', '.ok']);
    for (const name of RESERVED_CONFIG_SEGMENTS) {
      expect(isReservedConfigSegment(name)).toBe(true);
    }
  });

  test('matches case-insensitively, as a case-insensitive filesystem would', () => {
    expect(isReservedConfigSegment('.OK')).toBe(true);
    expect(isReservedConfigSegment('.Ok')).toBe(true);
    expect(isReservedConfigSegment('.Open-Knowledge')).toBe(true);
    expect(isReservedConfigSegment('.OPEN-KNOWLEDGE')).toBe(true);
    expect(isReservedConfigSegment('.OpenKnowledge')).toBe(true);
  });

  test('leaves near-miss segments alone', () => {
    for (const segment of [
      'ok',
      'open-knowledge',
      'openknowledge',
      '.okrc',
      '.openknowledge-cloud',
      '.ok.lock',
      '.ok ',
      'x.ok',
      '.ok/config.yml',
      '.git',
      '',
    ]) {
      expect(isReservedConfigSegment(segment), segment).toBe(false);
    }
  });
});
