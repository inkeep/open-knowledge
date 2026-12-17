import { render, screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { Alert, AlertAction, AlertDescription, AlertTitle } from './alert';

withAppStylesheet();

describe('Alert', () => {
  test('announces as a live alert by default', () => {
    render(<Alert>Disk is full</Alert>);

    expect(screen.getByRole('alert')).toHaveTextContent('Disk is full');
  });

  test('a caller-supplied role replaces the assertive default', () => {
    render(<Alert role="note">Part of a plugin</Alert>);

    expect(screen.getByRole('note')).toHaveTextContent('Part of a plugin');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('title and description render inside the alert', () => {
    render(
      <Alert>
        <AlertTitle>Update available</AlertTitle>
        <AlertDescription>Restart to apply it.</AlertDescription>
      </Alert>,
    );

    const alert = within(screen.getByRole('alert'));
    expect(alert.getByText('Update available')).toBeVisible();
    expect(alert.getByText('Restart to apply it.')).toBeVisible();
  });

  test('the action is available inside the alert', () => {
    render(
      <Alert>
        <AlertTitle>Heads up</AlertTitle>
        <AlertAction>
          <button type="button">Dismiss</button>
        </AlertAction>
      </Alert>,
    );

    const dismiss = within(screen.getByRole('alert')).getByRole('button', { name: 'Dismiss' });
    expect(dismiss).toBeVisible();
  });

  test('gives an icon child its own column so the text block stays aligned', () => {
    render(
      <Alert>
        <svg data-testid="icon" aria-hidden="true" />
        <AlertTitle>Heads up</AlertTitle>
        <AlertDescription>Something changed.</AlertDescription>
      </Alert>,
    );

    const alert = within(screen.getByRole('alert'));
    const icon = alert.getByTestId('icon').getBoundingClientRect();
    const title = alert.getByText('Heads up').getBoundingClientRect();
    const description = alert.getByText('Something changed.').getBoundingClientRect();
    expect(icon.width).toBeGreaterThan(0);
    expect(title.left).toBeGreaterThan(icon.right);
    expect(description.left).toBe(title.left);
    expect(description.top).toBeGreaterThan(title.top);
  });

  test('the destructive variant tints the box and its description', () => {
    render(
      <Alert variant="destructive">
        Deletion failed
        <AlertDescription>Try again.</AlertDescription>
        <span style={{ color: 'var(--destructive)' }} data-testid="destructive-color" />
        <span
          style={{ color: 'color-mix(in oklab, var(--destructive) 90%, transparent)' }}
          data-testid="destructive-description-color"
        />
      </Alert>,
    );

    const color = (element: Element) => getComputedStyle(element).color;
    expect(color(screen.getByRole('alert'))).toBe(color(screen.getByTestId('destructive-color')));
    expect(color(screen.getByText('Try again.'))).toBe(
      color(screen.getByTestId('destructive-description-color')),
    );
  });

  test('caller className composes with the base classes rather than replacing them', () => {
    render(<Alert className="my-[12px] bg-[rgb(10,20,30)]">Notice</Alert>);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveStyle({
      display: 'grid',
      marginTop: '12px',
      marginBottom: '12px',
      backgroundColor: 'rgb(10, 20, 30)',
    });
    expect(Number.parseFloat(getComputedStyle(alert).borderTopLeftRadius)).toBeGreaterThan(0);
  });
});
