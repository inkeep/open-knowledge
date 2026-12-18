import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { ConflictView } from './ConflictView';

withAppStylesheet();

afterEach(async () => {
  cleanup();
  await dynamicActivate('en');
});

async function mount(props: {
  ours: string;
  base: string;
  theirs: string;
  conflictKind?: 'git' | 'stale-external-write';
  onResolve?: (content: string) => void | Promise<void>;
}) {
  const onResolve = props.onResolve ?? vi.fn();
  renderWithI18n(
    <ConflictView
      fileName="notes/plan.md"
      conflictKind={props.conflictKind}
      ours={props.ours}
      base={props.base}
      theirs={props.theirs}
      onResolve={onResolve}
    />,
  );
  return onResolve;
}

const IDENTICAL_WITH_MARKERS = 'intro\n<<<<<<< OURS\na\n=======\nb\n>>>>>>> THEIRS\ntail\n';

test('a conflict the three-way merge resolves cleanly still offers Apply', async () => {
  await mount({
    base: 'alpha\nbeta\ngamma\n',
    ours: 'alpha\nThe rollout plan is ready.\nbeta\ngamma\n',
    theirs: 'alpha\nbeta\nThe rollout plan is ready.\ngamma\n',
  });

  expect(screen.queryByRole('button', { name: /^Accept current/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Apply changes' })).toBeTruthy();
});

test('a file with no trailing newline does not gain one', async () => {
  // Byte-exact round-tripping is the write-path contract (precedent #fidelity-bar-at-intake).
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE',
    ours: 'intro\n\nOURS',
    theirs: 'intro\n\nTHEIRS',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));
  await act(async () => screen.getByRole('button', { name: 'Apply changes' }).click());

  expect(onResolve).toHaveBeenCalledTimes(1);
  expect(onResolve.mock.calls[0][0]).toBe('intro\n\nOURS');
});

test('Show original stays shut while a redo stack is standing', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));
  await act(async () => screen.getByRole('button', { name: 'Undo' }).click());

  const redo = screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
  expect(redo.disabled).toBe(false);
  const toggle = screen.getByRole('button', { name: 'Show original' }) as HTMLButtonElement;
  expect(toggle.disabled).toBe(true);
});

test('Apply commits once however many times it is clicked', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));

  const apply = screen.getByRole('button', { name: 'Apply changes' });
  apply.click();
  apply.click();
  await act(async () => apply.click());

  expect(onResolve).toHaveBeenCalledTimes(1);
});

test('the Apply latch is held until the resolve settles, not until the next tick', async () => {
  const { promise: inFlight, resolve: release } = Promise.withResolvers<void>();
  const onResolve = vi.fn(() => inFlight);

  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
    onResolve,
  });
  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));

  const apply = screen.getByRole('button', { name: 'Apply changes' });
  await act(async () => apply.click());
  await act(async () => apply.click());
  expect(onResolve).toHaveBeenCalledTimes(1);

  release();
  await act(async () => {});
});

test('a marker-lookalike line in the content withholds every control', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\ntail\n',
    ours: 'intro\n\nOurs Section\n\nours body\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\ntail\n',
    onResolve,
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Accept current/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Accept incoming/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(onResolve).not.toHaveBeenCalled();
});

test('identical stale versions label their choice without a conflict index', async () => {
  await mount({
    conflictKind: 'stale-external-write',
    base: '',
    ours: 'same bytes\n',
    theirs: 'same bytes\n',
  });

  expect(screen.getByRole('button', { name: 'Accept current' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Accept incoming' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /for conflict/ })).toBeNull();
  expect(screen.getByText(/Both versions are identical/)).toBeTruthy();
});

test('the identical-versions banner maps each button to its protection outcome', async () => {
  await mount({
    conflictKind: 'stale-external-write',
    base: '',
    ours: 'same bytes\n',
    theirs: 'same bytes\n',
  });

  const banner = screen.getByText(/Both versions are identical/).textContent ?? '';
  expect(banner).toContain("Accept current leaves OpenKnowledge's protection on");
  expect(banner).toContain('Accept incoming turns that protection off');
});

test('identical stale versions withhold the choice when the shared content misparses', async () => {
  const onResolve = vi.fn();
  await mount({
    conflictKind: 'stale-external-write',
    base: '',
    ours: IDENTICAL_WITH_MARKERS,
    theirs: IDENTICAL_WITH_MARKERS,
    onResolve,
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Accept current/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Accept incoming/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(onResolve).not.toHaveBeenCalled();
});

test('an ordinary conflict is unaffected by the parse check', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });

  expect(screen.queryByText(/look like conflict markers/)).toBeNull();
  expect(await screen.findByRole('button', { name: /^Accept current/ })).toBeTruthy();
});

test('resolving one conflict does not make the others look misparsed', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(await screen.findAllByRole('button', { name: /^Accept current/ })).toHaveLength(2);

  const [first] = await screen.findAllByRole('button', { name: /^Accept current/ });
  fireEvent.click(first);

  expect(screen.queryByText(/look like conflict markers/)).toBeNull();
  expect(screen.getAllByRole('button', { name: /^Accept current/ })).toHaveLength(1);
});

test('both explanatory strips announce themselves to screen readers', async () => {
  await mount({
    base: 'intro\n\ntail\n',
    ours: 'intro\n\nOurs Section\n\nours body\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\ntail\n',
  });
  expect(await screen.findByRole('status')).toHaveProperty(
    'textContent',
    expect.stringContaining('look like conflict markers'),
  );

  cleanup();

  await mount({ base: 'intro\n', ours: '', theirs: 'intro\n\nTHEIRS\n' });
  const banners = screen.getAllByRole('status');
  expect(banners.length).toBeGreaterThan(0);
  expect(banners.some((b) => /deleted on the current branch/.test(b.textContent ?? ''))).toBe(true);
});

test('each conflict has distinguishable control names', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(
    await screen.findByRole('button', { name: 'Accept current version for conflict 1' }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Accept current version for conflict 2' }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Accept incoming version for conflict 2' }),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Accept both versions for conflict 1' })).toBeTruthy();
});

test('resolving, undoing and redoing are announced', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });
  const live = () => document.querySelector('[aria-live="polite"]')?.textContent ?? '';

  expect(live()).toBe('');

  const [first] = await screen.findAllByRole('button', { name: /^Accept current/ });
  fireEvent.click(first);
  expect(live()).toBe('Conflicts remaining: 1.');

  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));
  expect(live()).toBe('All conflicts resolved. Apply changes to save.');

  await act(async () => screen.getByRole('button', { name: 'Undo' }).click());
  expect(live()).toBe('Conflicts remaining: 1.');
});

test('a refusal never renders alongside live controls', async () => {
  await mount({
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOurs One\n\nours body\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nNew Section\n=======\n\ntheirs body\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
  });

  expect(await screen.findByText(/look like conflict markers/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Accept current/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Accept incoming/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Accept both/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
});

test('accepting the side that has a trailing newline keeps exactly one', async () => {
  const onResolve = vi.fn();
  await mount({
    base: 'intro\n\nBASE',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS',
    onResolve,
  });

  fireEvent.click(await screen.findByRole('button', { name: /^Accept current/ }));
  await act(async () => screen.getByRole('button', { name: 'Apply changes' }).click());

  expect(onResolve.mock.calls[0][0]).toBe('intro\n\nOURS\n');
});

test('a language change does not discard accepted resolutions', async () => {
  const onResolve = vi.fn();
  const props = {
    fileName: 'notes/plan.md',
    base: 'intro\n\nBASE ONE\n\nmiddle\n\nBASE TWO\n\ntail\n',
    ours: 'intro\n\nOURS ONE\n\nmiddle\n\nOURS TWO\n\ntail\n',
    theirs: 'intro\n\nTHEIRS ONE\n\nmiddle\n\nTHEIRS TWO\n\ntail\n',
    onResolve,
  };
  renderWithI18n(<ConflictView {...props} />);
  const [first] = await screen.findAllByRole('button', { name: /^Accept current/ });
  fireEvent.click(first);
  expect(screen.getAllByRole('button', { name: /^Accept current/ })).toHaveLength(1);

  await act(() => dynamicActivate('es'));
  expect(screen.queryByRole('button', { name: /^Accept current/ })).toBeNull();
  await act(() => dynamicActivate('en'));

  expect(screen.getAllByRole('button', { name: /^Accept current/ })).toHaveLength(1);
});

test('the diff region is a named, keyboard-reachable landmark', async () => {
  await mount({
    base: 'intro\n\nBASE\n',
    ours: 'intro\n\nOURS\n',
    theirs: 'intro\n\nTHEIRS\n',
  });
  const region = screen.getByRole('region', { name: /Conflict diff for/ });
  expect(region.getAttribute('tabindex')).toBe('0');
  expect(region.tagName).toBe('SECTION');
});
