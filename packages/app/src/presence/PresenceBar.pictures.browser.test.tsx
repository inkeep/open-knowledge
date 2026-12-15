import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, assert, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const BROKEN_PICTURE = 'data:image/png;base64,bm90IGEgcGljdHVyZQ==';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: 'roadmap',
    systemProvider: null,
    openDocument: () => {},
    readOnlyDocument: undefined,
  }),
}));
vi.mock('./use-collaborator-follow', () => ({
  useCollaboratorFollow: () => ({ target: null, startFollowing: () => {} }),
}));

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty('font-size');
});

function person(principalId: string, name: string, image?: string): HumanParticipant {
  return {
    kind: 'human',
    clientId: principalId.length,
    user: {
      type: 'human',
      name,
      color: '#2563eb',
      tabId: `${principalId}-tab`,
      principalId,
      ...(image === undefined ? {} : { image }),
    },
    tabCount: 1,
    currentDoc: 'roadmap',
    lastActiveAt: 100,
  };
}

function showPresence(participants: readonly HumanParticipant[]) {
  return render(
    <TooltipProvider>
      <PresenceBar current={[...participants]} crossDoc={[]} />
    </TooltipProvider>,
  );
}

function badge(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Follow ${name}` });
}

function pictureIn(element: HTMLElement): HTMLImageElement | null {
  return element.querySelector('img');
}

async function brokenPictureFails(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = new Image();
    probe.onerror = () => resolve();
    probe.onload = () => reject(new Error('the broken picture loaded'));
    probe.src = BROKEN_PICTURE;
  });
}

test("shows the picture the brain stamped on a collaborator's presence, without a referrer", async () => {
  showPresence([person('sam', 'Sam Lee', PICTURE)]);

  await waitFor(() => expect(pictureIn(badge('Sam Lee'))).not.toBeNull());
  expect(pictureIn(badge('Sam Lee'))?.getAttribute('src')).toBe(PICTURE);
  expect(pictureIn(badge('Sam Lee'))?.referrerPolicy).toBe('no-referrer');
  expect(badge('Sam Lee').textContent).toBe('');
});

test('shows one initial and keeps the full accessible name when a picture is absent', async () => {
  showPresence([person('sam', 'Sam Lee', PICTURE), person('dana', 'Dana Fox')]);

  await waitFor(() => expect(pictureIn(badge('Sam Lee'))).not.toBeNull());
  const fallback = badge('Dana Fox');
  expect(pictureIn(fallback)).toBeNull();
  expect(fallback.textContent).toBe('D');
});

test('shows one initial and keeps the full accessible name when a picture fails', async () => {
  await brokenPictureFails();
  showPresence([person('sam', 'Sam Lee', PICTURE), person('dana', 'Dana Fox', BROKEN_PICTURE)]);

  await waitFor(() => expect(pictureIn(badge('Sam Lee'))).not.toBeNull());
  await brokenPictureFails();
  const fallback = badge('Dana Fox');
  expect(pictureIn(fallback)).toBeNull();
  expect(fallback.textContent).toBe('D');
});

describe('human letter avatar', () => {
  withAppStylesheet();

  const referenceInk = { width: 8, height: 11 };
  const badgeFill = [200, 224, 255];
  const letterFill = [27, 25, 18];

  async function letterInk(avatar: HTMLElement) {
    await page.elementLocator(avatar).unhover();
    await Promise.all(avatar.getAnimations().map((animation) => animation.finished));
    const captureState = {
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      hovered: avatar.matches(':hover'),
      scale: getComputedStyle(avatar).scale,
      bounds: avatar.getBoundingClientRect(),
    };
    const png = await page.screenshot({ element: avatar, scale: 'css', save: false });
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    expect([width, height], `Badge before capture: ${JSON.stringify(captureState)}`).toEqual([
      28, 28,
    ]);
    const context = new OffscreenCanvas(width, height).getContext('2d');
    assert(context, 'The browser can read the badge pixels');
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    const inkThreshold = (badgeFill[0] + letterFill[0]) / 2;
    const interiorRadius = width * 0.4;

    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const distance = Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2);
        if (distance <= interiorRadius && data[(y * width + x) * 4] < inkThreshold) {
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
    }
    expect(right, 'The fallback paints visible ink').toBeGreaterThanOrEqual(left);
    return { width: right - left + 1, height: bottom - top + 1 };
  }

  test.each([
    { label: 'single-word', name: 'Kilo' },
    { label: 'two-word', name: 'K Q' },
  ])('paints a reference-sized K for a $label name', async ({ name }) => {
    const fallback = person('local', name);
    const { container } = showPresence([
      { ...fallback, user: { ...fallback.user, color: '#c8e0ff' } },
    ]);
    container.classList.add('antialiased');

    const avatar = badge(name);
    expect(avatar.textContent).toBe('K');
    expect(getComputedStyle(avatar).backgroundColor).toBe(`rgb(${badgeFill.join(', ')})`);
    const { color, fontFamily, fontSize, fontWeight } = getComputedStyle(screen.getByText('K'));
    expect(color).toBe(`rgb(${letterFill.join(', ')})`);
    await document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`, 'K');
    await waitFor(() => expect(getComputedStyle(avatar).opacity).toBe('1'));

    const ink = await letterInk(avatar);
    expect(
      Math.abs(ink.height - referenceInk.height),
      `Painted K height was ${ink.height}px`,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(ink.width - referenceInk.width),
      `Painted K width was ${ink.width}px`,
    ).toBeLessThanOrEqual(1);
  });

  test.each([
    { label: 'a wide initial', name: 'W W', initial: 'W', accessibleName: 'Follow W W' },
    { label: 'the empty-name fallback', name: '', initial: '?', accessibleName: 'Follow' },
  ])('fits $label within the presence badge', async ({ name, initial, accessibleName }) => {
    showPresence([person('local', name)]);

    const avatar = screen.getByRole('button', { name: accessibleName });
    expect(avatar.textContent).toBe(initial);
    const glyph = screen.getByText(initial);
    const { fontFamily, fontSize, fontWeight } = getComputedStyle(glyph);
    await document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`, initial);

    expect(glyph.getBoundingClientRect().width).toBeLessThanOrEqual(
      avatar.getBoundingClientRect().width,
    );
  });
});
