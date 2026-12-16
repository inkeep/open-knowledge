import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';
import type { FollowTarget } from './use-collaborator-follow';

const follow = vi.hoisted(() => ({ target: null as FollowTarget | null }));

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
  useCollaboratorFollow: () => ({ target: follow.target, startFollowing: () => {} }),
}));

withAppStylesheet();

afterEach(() => {
  cleanup();
  follow.target = null;
  vi.restoreAllMocks();
});

function person(principalId: string, name: string, color: string): HumanParticipant {
  return {
    kind: 'human',
    clientId: principalId.length,
    user: { type: 'human', name, color, tabId: `${principalId}-tab`, principalId },
    tabCount: 1,
    currentDoc: 'roadmap',
    lastActiveAt: 100,
  };
}

const sam = person('sam', 'Sam Lee', '#2563eb');
const ada = person('ada', 'Ada Park', '#16a34a');
const priya = person('priya', 'Priya Nair', '#9333ea');
const kim = person('kim', 'Kim Ito', '#0891b2');

function Header({ participants }: { participants: HumanParticipant[] }) {
  return (
    <TooltipProvider>
      <div className="flex w-96 items-center justify-end gap-1">
        <PresenceBar current={participants} crossDoc={[]} />
        <span data-testid="neighbour" className="h-7 w-0 shrink-0" />
      </div>
    </TooltipProvider>
  );
}

function avatar(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Follow ${name}` });
}

function box(element: Element): { x: number; y: number; width: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width };
}

async function motionSettled(): Promise<void> {
  await Promise.all(
    document.getAnimations().map((animation) => animation.finished.catch(() => {})),
  );
}

async function preferReducedMotion(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

test('an avatar that changes place slides from where it was', async () => {
  const view = render(<Header participants={[sam, ada, priya]} />);
  const before = box(avatar('Priya Nair'));

  view.rerender(<Header participants={[priya, sam, ada]} />);
  const start = box(avatar('Priya Nair'));
  await motionSettled();
  const end = box(avatar('Priya Nair'));

  expect(end.x).toBeLessThan(before.x - 20);
  expect(start.x).toBeCloseTo(before.x, 0);
});

test('a collaborator who leaves fades out in place and cannot be reached while fading', async () => {
  const view = render(<Header participants={[sam, ada]} />);
  const bar = view.container.querySelector<HTMLElement>('[data-slot="presence-bar"]');
  if (!bar) throw new Error('presence bar not rendered');
  const where = box(avatar('Ada Park'));
  expect(within(bar).getAllByText('A')).toHaveLength(1);

  view.rerender(<Header participants={[sam]} />);

  expect(screen.queryByRole('button', { name: 'Follow Ada Park' })).toBeNull();
  const fading = within(bar).getByText('A');
  expect(box(fading.closest('[style]') ?? fading).x).toBeCloseTo(where.x, 0);
  expect(fading.closest('[inert]')).not.toBeNull();

  await expect.poll(() => within(bar).queryByText('A')).toBeNull();
  expect(avatar('Sam Lee')).toBeTruthy();
});

test('the last collaborator to leave still fades out', async () => {
  const view = render(<Header participants={[sam]} />);
  const bar = view.container.querySelector<HTMLElement>('[data-slot="presence-bar"]');
  if (!bar) throw new Error('presence bar not rendered');

  view.rerender(<Header participants={[]} />);

  expect(screen.queryByRole('button', { name: 'Follow Sam Lee' })).toBeNull();
  expect(document.querySelector('[data-slot="presence-bar"]')).toBeNull();
  expect(within(bar).getByText('S')).toBeTruthy();
  await expect.poll(() => within(bar).queryByText('S')).toBeNull();
});

test('with reduced motion, avatars land in place at full size with nothing sliding or scaling', async () => {
  await preferReducedMotion();
  const view = render(<Header participants={[sam, ada, priya]} />);

  view.rerender(<Header participants={[priya, sam, ada, kim]} />);
  const now = ['Priya Nair', 'Sam Lee', 'Ada Park', 'Kim Ito'].map((name) => box(avatar(name)));
  await motionSettled();
  const settled = ['Priya Nair', 'Sam Lee', 'Ada Park', 'Kim Ito'].map((name) => box(avatar(name)));

  expect(now).toEqual(settled);
});

test('a bar its neighbours moved does not replay a slide on the next presence update', async () => {
  const view = render(<Header participants={[sam, ada]} />);
  screen.getByTestId('neighbour').style.width = '120px';
  const moved = box(avatar('Sam Lee'));

  view.rerender(<Header participants={[sam, ada]} />);
  const start = box(avatar('Sam Lee'));
  await motionSettled();

  expect(start).toEqual(moved);
  expect(box(avatar('Sam Lee'))).toEqual(moved);
});

test('the overflow chip keeps its look while it fades out', async () => {
  const lee = person('lee', 'Lee Moss', '#dc2626');
  const view = render(
    <Header participants={[sam, ada, priya, kim, lee, person('ivy', 'Ivy Chen', '#ca8a04')]} />,
  );
  const chip = document.querySelector<HTMLElement>('[data-presence-key="overflow"]');
  if (!chip) throw new Error('overflow chip not rendered');
  const background = getComputedStyle(chip).backgroundColor;

  view.rerender(<Header participants={[sam, ada, priya, kim]} />);

  const ghost = document.querySelector<HTMLElement>('[inert] [data-slot="presence-overflow"]');
  if (!ghost) throw new Error('overflow chip did not fade out in place');
  expect(ghost.hasAttribute('data-presence-key')).toBe(false);
  expect(getComputedStyle(ghost).backgroundColor).toBe(background);
});

function fadingCopy(initial: string): HTMLElement {
  const copy = within(document.querySelector<HTMLElement>('[inert]') ?? document.body)
    .getByText(initial)
    .closest<HTMLElement>('[inert] > *');
  if (!copy) throw new Error(`no fading copy of ${initial}`);
  return copy;
}

test('a followed collaborator who leaves starts fading from exactly where it stood', async () => {
  follow.target = ada;
  const view = render(<Header participants={[sam, ada]} />);
  await motionSettled();
  const followed = screen.getByRole('button', { name: /Ada Park/ });
  expect(followed.getAttribute('aria-pressed')).toBe('true');
  const where = followed.getBoundingClientRect();
  expect(where.top).toBeLessThan(avatar('Sam Lee').getBoundingClientRect().top);

  view.rerender(<Header participants={[sam]} />);
  const copy = fadingCopy('A').getBoundingClientRect();

  expect(copy.top).toBeCloseTo(where.top, 0);
  expect(copy.left).toBeCloseTo(where.left, 0);
  expect(copy.width).toBeCloseTo(where.width, 0);
});

test('a collaborator who leaves while still appearing fades from how faint it was', async () => {
  const view = render(<Header participants={[sam]} />);
  view.rerender(<Header participants={[sam, ada]} />);
  const appearing = avatar('Ada Park');
  for (const animation of appearing.getAnimations()) animation.currentTime = 40;
  const opacity = Number(getComputedStyle(appearing).opacity);
  const width = appearing.getBoundingClientRect().width;
  expect(opacity).toBeGreaterThan(0.2);
  expect(opacity).toBeLessThan(0.9);

  view.rerender(<Header participants={[sam]} />);
  const copy = fadingCopy('A');

  expect(Number(getComputedStyle(copy).opacity)).toBeCloseTo(opacity, 1);
  expect(copy.getBoundingClientRect().width).toBeCloseTo(width, 0);
});

test('a fading avatar holds its place when someone else leaves during its fade', async () => {
  const view = render(<Header participants={[sam, ada, priya]} />);
  const where = box(avatar('Ada Park'));

  view.rerender(<Header participants={[sam, priya]} />);
  view.rerender(<Header participants={[priya]} />);

  expect(box(fadingCopy('A')).x).toBeCloseTo(where.x, 0);
});

test('a presence update that moves nobody lets a running slide finish on top', async () => {
  const view = render(<Header participants={[sam, ada, priya]} />);
  view.rerender(<Header participants={[priya, sam, ada]} />);
  const sliding = avatar('Priya Nair');
  const slide = sliding.getAnimations().find((animation) => !(animation instanceof CSSTransition));
  if (!slide) throw new Error('no slide started');

  view.rerender(<Header participants={[{ ...priya, lastActiveAt: 200 }, sam, ada]} />);

  expect(sliding.getAnimations()).toContain(slide);
  expect(sliding.hasAttribute('data-presence-crossing')).toBe(true);
});

test('with reduced motion, a collaborator who leaves fades without shrinking', async () => {
  await preferReducedMotion();
  const view = render(<Header participants={[sam, ada]} />);
  const width = box(avatar('Ada Park')).width;

  view.rerender(<Header participants={[sam]} />);
  const copy = fadingCopy('A');
  for (const animation of copy.getAnimations()) animation.currentTime = 160;

  expect(Number(getComputedStyle(copy).opacity)).toBeLessThan(1);
  expect(box(copy).width).toBeCloseTo(width, 0);
});

test('a sliding avatar keeps moving smoothly when the bar shifts under it', async () => {
  const view = render(<Header participants={[sam, ada, priya]} />);
  view.rerender(<Header participants={[priya, sam, ada]} />);
  const sliding = avatar('Priya Nair');
  for (const animation of sliding.getAnimations()) animation.currentTime = 40;
  const before = box(sliding);

  view.rerender(<Header participants={[priya, sam]} />);

  expect(box(sliding).x).toBeCloseTo(before.x, 0);
});

test('an avatar whose move is undone before it starts is not left above its neighbours', async () => {
  const view = render(<Header participants={[sam, ada, priya]} />);
  view.rerender(<Header participants={[priya, sam, ada]} />);
  expect(avatar('Priya Nair').hasAttribute('data-presence-crossing')).toBe(true);

  view.rerender(<Header participants={[sam, ada, priya]} />);

  expect(avatar('Priya Nair').hasAttribute('data-presence-crossing')).toBe(false);
});
