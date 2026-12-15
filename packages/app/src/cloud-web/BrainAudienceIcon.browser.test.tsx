import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAudienceIcon } from './BrainAudienceIcon';

afterEach(() => {
  cleanup();
});

describe('BrainAudienceIcon', () => {
  test('names the audience of a private or team brain for assistive technology', () => {
    renderWithI18n(
      <>
        <BrainAudienceIcon audience="restricted" />
        <BrainAudienceIcon audience="team" />
      </>,
    );
    expect(screen.getAllByRole('img').map((icon) => icon.getAttribute('aria-label'))).toEqual([
      'Private',
      'Team',
    ]);
  });

  test('stays hidden from assistive technology when decorative or the audience is unknown', () => {
    const { container } = renderWithI18n(
      <>
        <BrainAudienceIcon audience="restricted" decorative />
        <BrainAudienceIcon audience="team" decorative />
        <BrainAudienceIcon audience={null} />
      </>,
    );
    const icons = container.querySelectorAll('svg');
    expect(icons).toHaveLength(3);
    expect(screen.queryAllByRole('img')).toEqual([]);
    expect([...icons].map((icon) => icon.getAttribute('aria-hidden'))).toEqual([
      'true',
      'true',
      'true',
    ]);
  });
});
