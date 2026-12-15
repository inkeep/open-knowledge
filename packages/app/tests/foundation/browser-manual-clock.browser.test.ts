import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

const actions = [
  {
    name: 'a native hover',
    run: (name: string) => userEvent.hover(page.getByRole('button', { name })),
    hovers: true,
  },
  {
    name: 'a locator lookup',
    run: (name: string) => page.getByRole('button', { name }).findElement(),
    hovers: false,
  },
];

test.each(actions)(
  '$name leaves the manual fake clock under test control while its target is pending',
  async ({ name, run, hovers }) => {
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    const button = document.createElement('button');
    button.textContent = name;
    let reveal: ReturnType<typeof realSetTimeout> | undefined;
    onTestFinished(() => {
      if (reveal !== undefined) realClearTimeout(reveal);
      button.remove();
      vi.useRealTimers();
    });
    let trustedHover = false;
    button.addEventListener('mouseenter', (event) => {
      trustedHover = event.isTrusted;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 1);
    expect(vi.getTimerCount()).toBe(1);
    let settled = false;
    let pendingAtReveal = false;
    const action = run(name).then(() => {
      settled = true;
    });
    reveal = realSetTimeout(() => {
      pendingAtReveal = !settled;
      document.body.append(button);
    }, 300);
    await action;
    expect(pendingAtReveal).toBe(true);
    expect(button.isConnected).toBe(true);
    if (hovers) expect(trustedHover).toBe(true);
    expect(fired).toBe(false);
    vi.advanceTimersByTime(1);
    expect(fired).toBe(true);
  },
);
