import { expect, onTestFinished, test } from 'vitest';
import { bindPaneActionSlot, paneActionRoom } from './pane-action-slot';

function mountTabRow() {
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;box-sizing:border-box;width:400px;padding-inline-end:0px';
  const strip = document.createElement('div');
  strip.setAttribute('data-editor-tab-overflow-root', '');
  strip.style.cssText = 'display:flex;flex:1 1 0;min-width:0;column-gap:0px';
  const tab = document.createElement('div');
  tab.setAttribute('data-editor-tab-sortable', '');
  tab.setAttribute('aria-current', 'page');
  tab.style.cssText = 'flex:none;width:100px;min-inline-size:100px';
  const add = document.createElement('div');
  add.setAttribute('data-testid', 'editor-new-tab-button');
  add.style.cssText = 'flex:none;width:20px';
  strip.append(tab, add);
  const host = document.createElement('div');
  host.style.cssText = 'flex:none';
  row.append(strip, host);
  document.body.append(row);
  onTestFinished(() => row.remove());
  return { row, host };
}

test('an empty slot gives back room when the row gains end padding at the same width', async () => {
  const { row, host } = mountTabRow();
  const slot = bindPaneActionSlot(host, row);
  onTestFinished(() => slot.dispose());
  slot.allocate('notes', paneActionRoom(host, row), 200);
  expect(host.style.getPropertyValue('--pane-action-width')).toBe('200px');
  const width = row.getBoundingClientRect().width;
  row.style.paddingInlineEnd = '120px';
  expect(row.getBoundingClientRect().width).toBe(width);
  const room = paneActionRoom(host, row);
  expect(room).toBeLessThan(200);
  await expect.poll(() => host.style.getPropertyValue('--pane-action-width')).toBe(`${room}px`);
});
