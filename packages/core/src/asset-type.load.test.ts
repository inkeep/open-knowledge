import { expect, test, vi } from 'vitest';
import { cloudAssetExtFor } from './asset-type.ts';

const detectorLoad = vi.hoisted(() => ({ fails: true }));

vi.mock('file-type', async (importOriginal) => {
  if (detectorLoad.fails) throw new TypeError('Failed to fetch dynamically imported module');
  return importOriginal<typeof import('file-type')>();
});

const PNG_HEAD = Uint8Array.of(
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x1f,
  0x15,
  0xc4,
  0x89,
);

test('a sniff after the file-type detector failed to load identifies the file once the detector loads', async () => {
  await expect(cloudAssetExtFor('upload', PNG_HEAD)).rejects.toThrow();

  detectorLoad.fails = false;

  await expect(cloudAssetExtFor('upload', PNG_HEAD)).resolves.toBe('png');
});
