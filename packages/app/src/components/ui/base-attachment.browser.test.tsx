import { render } from '@testing-library/react';
import { test } from 'vitest';
import { cdp } from 'vitest/browser';
import { Attachment, AttachmentContent, AttachmentTitle } from './base-attachment';

test.for(['no-preference', 'reduce'] as const)(
  'attachment titles respect the %s motion preference',
  async (motion, { expect, onTestFinished }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: motion }],
    });
    expect(matchMedia(`(prefers-reduced-motion: ${motion})`).matches).toBe(true);

    for (const state of ['uploading', 'processing', 'done'] as const) {
      const { getByText } = render(
        <Attachment state={state}>
          <AttachmentContent>
            <AttachmentTitle>{state}.txt</AttachmentTitle>
          </AttachmentContent>
        </Attachment>,
      );
      const title = getByText(`${state}.txt`);
      const style = getComputedStyle(title);
      if (motion === 'reduce' || state === 'done') {
        expect(style.animationName, state).toBe('none');
        expect(style.webkitTextFillColor, state).not.toBe('rgba(0, 0, 0, 0)');
      } else {
        expect(style.animationName, state).toBe('shimmer');
      }
    }
  },
);
