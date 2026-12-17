import { render, screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import { Panel, PanelBody, PanelFooter, PanelHeader } from './panel';

describe('PanelFooter', () => {
  test('sits outside the scroll container, not within it', () => {
    render(
      <Panel>
        <PanelHeader>Queue</PanelHeader>
        <PanelBody data-testid="panel-body">
          <p>an item</p>
        </PanelBody>
        <PanelFooter data-testid="panel-footer">
          <button type="button">Send</button>
        </PanelFooter>
      </Panel>,
    );

    const body = screen.getByTestId('panel-body');
    const footer = screen.getByTestId('panel-footer');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(footer).toContainElement(send);
    expect(body).not.toContainElement(footer);
  });

  test('the body scrolls and the footer does not shrink', async () => {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());

    render(
      <Panel style={{ height: 120 }}>
        <PanelBody data-testid="panel-body">
          <p style={{ height: 300 }}>items</p>
        </PanelBody>
        <PanelFooter data-testid="panel-footer">
          <button type="button">Send</button>
        </PanelFooter>
      </Panel>,
    );

    const body = screen.getByTestId('panel-body');
    const footer = screen.getByTestId('panel-footer');
    expect(getComputedStyle(body).overflowY).toBe('auto');
    expect(getComputedStyle(footer).flexShrink).toBe('0');
    expect(getComputedStyle(footer).overflowY).not.toBe('auto');
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);

    const footerTop = footer.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    expect(body.scrollTop).toBeGreaterThan(0);
    expect(footer.getBoundingClientRect().top).toBe(footerTop);
  });
});
