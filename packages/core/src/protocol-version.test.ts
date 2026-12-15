import { expect, test } from 'vitest';
import { PROTOCOL_VERSION } from './protocol-version.ts';

test('a converged app reads a Cloud project without protocol drift because the flip leaves PROTOCOL_VERSION at 2', () => {
  expect(PROTOCOL_VERSION).toBe(2);
});
