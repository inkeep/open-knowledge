import { render } from '@testing-library/react';
import { assert, describe, expect, test } from 'vitest';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { RegisteredAgentIcon } from './RegisteredAgentIcon';

const registryIcon =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
  );

withAppStylesheet();

describe('RegisteredAgentIcon', () => {
  test('uses the local colorized Claude icon instead of the registry image', () => {
    const { container } = render(
      <RegisteredAgentIcon agentId="claude-acp" iconUrl={registryIcon} className="size-4" />,
    );

    expect(container.querySelector('img')).toBeNull();
    const icon = container.querySelector('svg');
    expect(icon?.querySelector('title')?.textContent).toBe('Claude icon');
    expect(icon?.style.getPropertyValue('--ok-brand-color')).toBe('#D97757');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
  });

  test('uses the local Codex brand gradient instead of the registry image', () => {
    const { container } = render(
      <RegisteredAgentIcon agentId="codex-acp" iconUrl={registryIcon} className="size-4" />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('linearGradient')).toBeTruthy();
    expect(
      [...container.querySelectorAll('stop')].map((stop) => stop.getAttribute('stop-color')),
    ).toEqual(['#B1A7FF', '#7A9DFF', '#3941FF']);
  });

  test('uses the local adaptive Cursor brand icon instead of the registry image', () => {
    const { container } = render(
      <RegisteredAgentIcon agentId="cursor" iconUrl={registryIcon} className="size-4" />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg title')?.textContent).toBe('Cursor icon');
  });

  test('keeps the registry image for agents without a local treatment', async () => {
    const { container } = render(
      <RegisteredAgentIcon agentId="goose" iconUrl={registryIcon} className="size-4" />,
    );

    expect(container.querySelector('svg')).toBeNull();
    const image = container.querySelector('img');
    assert(image);
    await image.decode();
    expect(image.getAttribute('src')).toBe(registryIcon);
    expect(image.naturalWidth).toBe(16);
  });

  test('inverts the registry image on dark themes so black marks stay visible', () => {
    const indicator = <RegisteredAgentIcon agentId="goose" iconUrl={registryIcon} />;
    const { container, rerender } = render(<div>{indicator}</div>);
    const image = container.querySelector('img');
    assert(image);
    expect(getComputedStyle(image).filter).toBe('none');

    rerender(<div className="dark">{indicator}</div>);

    expect(getComputedStyle(image).filter).toBe('invert(1)');
  });

  test('falls back to the neutral glyph when the registry image fails to load', async () => {
    const { container } = render(
      <RegisteredAgentIcon agentId="goose" iconUrl="data:image/png;base64,AA==" />,
    );
    const image = container.querySelector('img');
    assert(image);
    await expect(image.decode()).rejects.toMatchObject({ name: 'EncodingError' });

    await expect.poll(() => container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
