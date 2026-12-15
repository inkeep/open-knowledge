import { onlineManager } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellListStatus } from './ShellListStatus';
import * as shell from './shell-data';

export function renderShellListStatus(): void {
  renderWithI18n(<ShellListStatus refreshing={false} />);
}

export { act, installClientFetchWrapper, onlineManager, screen, shell };
