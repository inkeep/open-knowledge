import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { expect, test } from 'vitest';
import { localBrainAddress, localBrainShownAt } from './brain-window';

function brainIdOf(value: string): DeviceBrainId {
  const brainId = parseDeviceBrainId(value);
  if (brainId === undefined) throw new Error(`not a brain id: ${value}`);
  return brainId;
}

const BRAIN = brainIdOf('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
const PREFIXED_BRAIN = brainIdOf('brn_01jcx3r7m8e9fq2v5w6yz0abcd');

test('a brain read from its own address, with or without a document, is the brain the address was made for', () => {
  expect(localBrainShownAt(localBrainAddress(BRAIN))).toBe(BRAIN);
  const planAddress = localBrainAddress(PREFIXED_BRAIN, storedDocumentPath('notes/plan.md'));
  expect(planAddress).toBe(`${APP_SHELL_ORIGIN}/this-device/${PREFIXED_BRAIN}/#/notes/plan.md`);
  expect(localBrainShownAt(planAddress)).toBe(PREFIXED_BRAIN);
});

test('an address that shows no brain on this computer names none', () => {
  expect(localBrainShownAt(`${APP_SHELL_ORIGIN}/this-device`)).toBeUndefined();
  expect(localBrainShownAt(`${APP_SHELL_ORIGIN}/this-device/`)).toBeUndefined();
  expect(localBrainShownAt(`${APP_SHELL_ORIGIN}/this-device/settings`)).toBeUndefined();
  expect(localBrainShownAt(`https://localhost/this-device/${BRAIN}/`)).toBeUndefined();
});
