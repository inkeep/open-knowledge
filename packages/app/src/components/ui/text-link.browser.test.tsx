import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TextLink, TextLinkButton } from './text-link';

afterEach(() => {
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
});

describe('TextLink', () => {
  test('renders inline neutral underlined text without button padding and inherits nowrap in truncating containers', () => {
    renderWithI18n(
      <>
        <p className="text-sm text-muted-foreground">
          Need help? <TextLink href="/help">Read the guide</TextLink> or{' '}
          <TextLinkButton onClick={() => undefined}>Reset to default</TextLinkButton>.
        </p>
        <span className="block w-24 truncate">
          <TextLink href="/file" newTab focusRing="inset">
            A very long shared file name
          </TextLink>
        </span>
      </>,
    );

    const anchor = screen.getByRole('link', { name: 'Read the guide' });
    const button = screen.getByRole('button', { name: 'Reset to default' });
    const truncated = screen.getByRole('link', { name: 'A very long shared file name' });

    for (const control of [anchor, button]) {
      const style = getComputedStyle(control);
      expect(style.textDecorationLine).toBe('underline');
      expect(style.paddingTop).toBe('0px');
      expect(style.paddingBottom).toBe('0px');
      expect(style.paddingLeft).toBe('0px');
      expect(style.paddingRight).toBe('0px');
    }
    expect(getComputedStyle(anchor).display).toBe('inline');
    expect(getComputedStyle(truncated).whiteSpace).toBe('nowrap');
    expect(anchor.getAttribute('target')).toBeNull();
    expect(anchor.querySelector('svg')).toBeNull();
  });

  test('external links open in a new tab with arrow icon, hidden accessible description, and clean textContent', () => {
    const { container } = renderWithI18n(
      <p className="text-sm text-muted-foreground">
        Read the{' '}
        <TextLink href="https://openknowledge.ai/docs/features/account-deletion" external>
          deletion guide
        </TextLink>
        .
      </p>,
    );

    const link = screen.getByRole('link', { name: 'deletion guide' });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(container.querySelector('p')?.textContent).toBe('Read the deletion guide.');
    expect(link).toHaveAccessibleDescription('Opens in a new tab');

    const describedId = link.getAttribute('aria-describedby');
    expect(describedId).toBeTruthy();
    const hint = describedId ? document.getElementById(describedId) : null;
    expect(hint?.hidden).toBe(true);
  });

  test('external links route left-click and middle-click through desktop openExternal without hijacking right-click', async () => {
    const openExternal = vi.fn(async (_url: string) => undefined);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { shell: { openExternal } },
    });

    renderWithI18n(
      <TextLink href="https://openknowledge.ai/docs/plugins/slidev" external>
        Learn more
      </TextLink>,
    );

    const link = screen.getByRole('link', { name: 'Learn more' });
    expect(link).toHaveAccessibleDescription('Opens in your browser');

    await userEvent.click(link);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenLastCalledWith('https://openknowledge.ai/docs/plugins/slidev');

    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    expect(openExternal).toHaveBeenCalledTimes(2);

    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }));
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  test('newTab links show the new-tab affordance without calling desktop openExternal', () => {
    const openExternal = vi.fn(async (_url: string) => undefined);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { shell: { openExternal } },
    });

    const preventNavigationAfterBubbling = (event: Event) => event.preventDefault();
    document.addEventListener('click', preventNavigationAfterBubbling);
    try {
      renderWithI18n(
        <>
          <TextLink href="/acme/docs/#/Pricing" newTab>
            Pricing notes
          </TextLink>
          <TextLink href="https://openknowledge.ai/docs/plugins/slidev" external>
            External control
          </TextLink>
        </>,
      );

      const newTabLink = screen.getByRole('link', { name: 'Pricing notes' });
      const externalControl = screen.getByRole('link', { name: 'External control' });
      expect(newTabLink.getAttribute('target')).toBe('_blank');
      expect(newTabLink.getAttribute('rel')).toBe('noopener noreferrer');
      expect(newTabLink.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
      expect(newTabLink).toHaveAccessibleDescription('Opens in a new tab');

      fireEvent.click(newTabLink);
      expect(openExternal).not.toHaveBeenCalled();

      fireEvent.click(externalControl);
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('click', preventNavigationAfterBubbling);
    }
  });

  test('external link keeps its accessible description inside an open dialog', async () => {
    renderWithI18n(
      <Dialog open onOpenChange={() => undefined}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Info</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <TextLink href="https://openknowledge.ai/legal/self-serve-terms" external>
              Self-Serve Terms
            </TextLink>
          </DialogBody>
        </DialogContent>
      </Dialog>,
    );

    const link = await screen.findByRole('link', { name: 'Self-Serve Terms' });
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
  });

  test('supports focusableWhenDisabled button rendering without firing click', async () => {
    const onClick = vi.fn();
    renderWithI18n(
      <TextLinkButton disabled focusableWhenDisabled onClick={onClick}>
        Resend code
      </TextLinkButton>,
    );

    const button = screen.getByRole('button', { name: 'Resend code' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.focus();
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });
});
