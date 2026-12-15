import { describe, expect, test } from 'vitest';
import { isValidBranchName } from './git.ts';

describe('isValidBranchName', () => {
  test('accepts a plain branch', () => expect(isValidBranchName('main')).toBe(true));
  test('accepts a slashed namespaced branch', () =>
    expect(isValidBranchName('feat/foo')).toBe(true));
  test('accepts dots within a segment (not a `..` segment)', () =>
    expect(isValidBranchName('feat..ure')).toBe(true));
  test('accepts non-ASCII: the contract constrains bytes, not scripts', () => {
    expect(isValidBranchName('feature-café')).toBe(true);
    expect(isValidBranchName('функция-тест')).toBe(true);
  });

  test('rejects a non-string', () => {
    expect(isValidBranchName(null)).toBe(false);
    expect(isValidBranchName(undefined)).toBe(false);
    expect(isValidBranchName(42)).toBe(false);
  });
  test('rejects an empty string', () => expect(isValidBranchName('')).toBe(false));
  test('rejects a leading dash (git flag injection)', () => {
    expect(isValidBranchName('-rf')).toBe(false);
    expect(isValidBranchName('--upload-pack=evil')).toBe(false);
  });
  test('rejects control characters', () => {
    expect(isValidBranchName(`main${String.fromCharCode(0)}evil`)).toBe(false);
    expect(isValidBranchName(`main${String.fromCharCode(7)}bell`)).toBe(false);
  });
  test('rejects whitespace', () => {
    expect(isValidBranchName('feat ure')).toBe(false);
    expect(isValidBranchName('feat\ture')).toBe(false);
  });
  test('rejects a colon (refspec-separator injection)', () =>
    expect(isValidBranchName('HEAD:refs/heads/evil')).toBe(false));
  test('rejects a `..` path-traversal segment', () => {
    expect(isValidBranchName('feat/../evil')).toBe(false);
    expect(isValidBranchName('../evil')).toBe(false);
  });
});
