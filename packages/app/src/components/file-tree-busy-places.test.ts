import { describe, expect, test } from 'vitest';
import { releaseWhenSettled, treeBusyPlaces } from './file-tree-busy-places';

describe('treeBusyPlaces', () => {
  test('a busy folder covers what is inside it, and a busy page covers the folders that hold it', () => {
    const busy = treeBusyPlaces();
    busy.claim(['notes/']);

    expect(busy.overlaps(['notes/plan.md'])).toBe(true);
    expect(busy.overlaps(['notes/'])).toBe(true);
    expect(busy.overlaps(['notes-old/plan.md', 'plan.md'])).toBe(false);

    const other = treeBusyPlaces();
    other.claim(['archive/2026/report.md']);
    expect(other.overlaps(['archive/'])).toBe(true);
    expect(other.overlaps(['archive/2026/summary.md'])).toBe(false);
  });

  test('a claim that overlaps an earlier one waits until that one is released, and an unrelated one does not', async () => {
    const busy = treeBusyPlaces();
    const folderRename = busy.claim(['notes/', 'plans/']);
    const pageRename = busy.claim(['notes/plan.md', 'notes/plan-v2.md']);
    const unrelated = busy.claim(['readme.md']);
    let pageMayStart = false;
    void pageRename.waitsFor?.then(() => {
      pageMayStart = true;
    });

    expect(unrelated.waitsFor).toBeNull();
    await Promise.resolve();
    expect(pageMayStart).toBe(false);

    folderRename.release();
    await pageRename.waitsFor;
    expect(pageMayStart).toBe(true);
  });

  test('a path a claim only shows takes the busy mark without holding back other changes there', () => {
    const busy = treeBusyPlaces();
    const rename = busy.claim(['old.pdf', 'report.pdf'], { alsoShown: ['report'] });

    expect([...busy.snapshot().shown]).toEqual(['old.pdf', 'report.pdf', 'report']);
    expect(busy.overlaps(['report'])).toBe(false);
    expect(busy.overlaps(['report.pdf'])).toBe(true);
    expect(busy.snapshot().claimed).toEqual(['old.pdf', 'report.pdf']);
    expect(busy.claim(['report'], { shown: false }).waitsFor).toBeNull();

    rename.release();
    expect([...busy.snapshot().shown]).toEqual([]);
  });

  test('the snapshot lists every claimed path and shows only claims meant to be shown, until each is released', async () => {
    const busy = treeBusyPlaces();
    let notified = 0;
    busy.subscribe(() => {
      notified += 1;
    });
    const rename = busy.claim(['source.md', 'renamed.md']);
    const upload = busy.claim(['notes/photo.png'], { shown: false });

    expect(busy.snapshot().claimed).toEqual(['source.md', 'renamed.md', 'notes/photo.png']);
    expect([...busy.snapshot().shown]).toEqual(['source.md', 'renamed.md']);
    expect(busy.othersThan(rename)).toBe(true);

    await releaseWhenSettled(upload, Promise.reject(new Error('upload failed'))).catch(() => {});
    expect(busy.othersThan(rename)).toBe(false);
    rename.release();
    rename.release();

    expect(busy.snapshot().claimed).toEqual([]);
    expect(notified).toBe(4);
  });
});
