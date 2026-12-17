import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MirrorSource } from './MirrorSource.tsx';

describe('a Mirror Source block', () => {
  test('written with a name that has no value, is labelled as unnamed', () => {
    const { container } = renderWithI18n(<MirrorSource name={true}>Body</MirrorSource>);

    expect(screen.getByText('(no name)')).toBeInTheDocument();
    expect(screen.getByText('Body')).toBeVisible();
    expect(container.querySelector('[data-mirror-source-name="true"]')).toBeNull();
  });
});
