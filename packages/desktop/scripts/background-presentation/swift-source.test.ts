import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MENU_FIXTURE_PATH, renderMenuFixture } from './menu-fixture.ts';
import { MENU_ICON_ASSET_DIR } from './menu-icon-assets.ts';
import {
  renderAgentMarksSwift,
  renderSwiftPresentation,
  SWIFT_AGENT_MARKS_PATH,
  SWIFT_PRESENTATION_PATH,
} from './swift-source.ts';

const desktop = join(import.meta.dirname, '..', '..');

it('keeps the menu bar Swift copy and glyph in step with core; `vitest run -u` regenerates it', async () => {
  await expect(renderSwiftPresentation()).toMatchFileSnapshot(
    join(desktop, SWIFT_PRESENTATION_PATH),
  );
});

it('keeps the core menu fixture the Swift tests decode in step with core; `vitest run -u` regenerates it', async () => {
  await expect(renderMenuFixture()).toMatchFileSnapshot(join(desktop, MENU_FIXTURE_PATH));
});

it('embeds the committed 2x tray menu agent marks in the Swift menu bar; `vitest run -u` regenerates it', async () => {
  await expect(
    renderAgentMarksSwift((file) => readFileSync(join(desktop, MENU_ICON_ASSET_DIR, file))),
  ).toMatchFileSnapshot(join(desktop, SWIFT_AGENT_MARKS_PATH));
});
