import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { CloudVersionDriftBanner } from '@/components/CloudVersionDriftBanner';
import { resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  resetObservedProtocolVersionForTests,
  setObservedProtocolVersion,
} from '@/lib/server-protocol-store';

function installBridge(brainKind: 'cloud' | 'local'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      config: {
        projectPath: brainKind === 'cloud' ? '' : '/repo',
        projectKind: brainKind,
        capabilities: { localFs: brainKind === 'local' },
        cloudProject:
          brainKind === 'cloud'
            ? {
                origin: 'https://ok.example.com',
                projectId: '12345678-1234-4234-8234-123456789012',
                projectUrl: 'https://ok.example.com/projects/12345678-1234-4234-8234-123456789012',
                issuer: 'https://cp.example.com',
              }
            : null,
      },
    },
  });
}

afterEach(() => {
  cleanup();
  resetObservedProtocolVersionForTests();
  resetAppUpdateRequiredForTests();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('CloudVersionDriftBanner', () => {
  test('stays silent when the versions agree', () => {
    installBridge('cloud');
    act(() => setObservedProtocolVersion(PROTOCOL_VERSION));
    render(<CloudVersionDriftBanner />);
    expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull();
  });

  test('stays silent when the server reports no protocol version', () => {
    installBridge('cloud');
    act(() => setObservedProtocolVersion(undefined));
    render(<CloudVersionDriftBanner />);
    expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull();
  });

  test('never renders in a local window', () => {
    installBridge('local');
    act(() => setObservedProtocolVersion(PROTOCOL_VERSION + 1));
    render(<CloudVersionDriftBanner />);
    expect(screen.queryByTestId('cloud-version-drift-banner')).toBeNull();
  });
});
