import { I18nProvider } from '@lingui/react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { SettingsUrlValue } from './settings-url-value';

const PATH = '/acme/product-specs/mcp';
const COPY_LABEL = 'Copy MCP address';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe('SettingsUrlValue', () => {
  test.each([
    {
      origin: 'https://app.openknowledge.com',
      address: 'https://app.openknowledge.com/acme/product-specs/mcp',
      shownAddress: 'app.openknowledge.com/acme/product-specs/mcp',
    },
    {
      origin: 'http://127.0.0.1:4100',
      address: 'http://127.0.0.1:4100/acme/product-specs/mcp',
      shownAddress: '127.0.0.1:4100/acme/product-specs/mcp',
    },
  ])(
    '$origin displays the host and path and selects and copies the full address',
    async ({ origin, address, shownAddress }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(document, 'execCommand').mockReturnValue(false);
      const write = vi
        .spyOn(navigator.clipboard, 'writeText')
        .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
      render(
        <I18nProvider i18n={i18n}>
          <div className="w-[36rem] p-8">
            <SettingsUrlValue path={PATH} copyLabel={COPY_LABEL} origin={origin} />
          </div>
        </I18nProvider>,
      );
      const copy = screen.getByRole('button', { name: COPY_LABEL });
      const status = screen.getByRole('status');
      const value = screen.getByTitle(shownAddress);
      expect(value).toBeVisible();
      expect(value.textContent).toBe(shownAddress);

      await userEvent.click(copy);

      await vi.waitFor(() => expect(status).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
      expect(write).toHaveBeenLastCalledWith(address);
      expect(window.getSelection()?.toString()).toBe(address);

      write.mockClear();
      write.mockResolvedValue();
      await userEvent.click(copy);

      await vi.waitFor(() => expect(status).toHaveTextContent('Copied'));
      expect(write).toHaveBeenLastCalledWith(address);
      expect(value.textContent).toBe(shownAddress);
    },
  );
});
