import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { RestartServerButton } from './RestartServerButton';

let host: DesktopCloudHost | null = null;

afterEach(() => {
  cleanup();
  host?.uninstall();
  host = null;
});

describe('RestartServerButton by host', () => {
  test('a desktop cloud window renders nothing', () => {
    host = installDesktopCloudHost({ bound: false });
    const { container } = renderWithI18n(<RestartServerButton />);
    expect(container.innerHTML).toBe('');
  });
});
