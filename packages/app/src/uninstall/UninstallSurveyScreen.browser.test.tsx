import { UNINSTALL_FEEDBACK_REASONS } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallSurveyScreen } from './UninstallSurveyScreen';

function renderSurvey() {
  const onSend = vi.fn();
  const onSkip = vi.fn();
  renderWithI18n(<UninstallSurveyScreen onSend={onSend} onSkip={onSkip} />);
  return { onSend, onSkip };
}

function emailField(): HTMLInputElement {
  const field = screen.getByLabelText('Email address');
  if (!(field instanceof HTMLInputElement)) throw new Error('the email field is not an input');
  return field;
}

describe('uninstall churn survey', () => {
  test('offers every reason in the shared taxonomy, in its order and wording', () => {
    renderSurvey();

    expect(
      screen.getByRole('heading', { name: 'Thanks for giving OpenKnowledge a try.' }),
    ).toBeVisible();
    expect(screen.getByText('What you share is sent to the OpenKnowledge team.')).toBeVisible();

    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(UNINSTALL_FEEDBACK_REASONS.length);
    expect(
      UNINSTALL_FEEDBACK_REASONS.map((option) =>
        radios.indexOf(screen.getByRole('radio', { name: option.label })),
      ),
    ).toEqual(UNINSTALL_FEEDBACK_REASONS.map((_, index) => index));
  });

  test('nothing is answered until the user fills something in', async () => {
    const { onSend } = renderSurvey();

    for (const radio of screen.getAllByRole('radio')) {
      expect(radio.getAttribute('aria-checked')).toBe('false');
    }
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({});
  });

  test('sends the picked reason as its slug, not its label', async () => {
    const { onSend } = renderSurvey();

    await page.getByRole('radio', { name: 'It was missing a feature I needed' }).click();
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({ reason: 'missing-feature' });
  });

  test('sends the note alongside the reason, trimmed', async () => {
    const { onSend } = renderSurvey();

    await page.getByRole('radio', { name: 'Something else' }).click();
    await page.getByLabelText("Anything you'd like to add? (optional)").fill('  it lagged ');
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({ reason: 'other', note: 'it lagged' });
  });

  test('a whitespace-only note is not an answer', async () => {
    const { onSend } = renderSurvey();

    await page.getByLabelText("Anything you'd like to add? (optional)").fill('   ');
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({});
  });

  test('the email field is hidden and disabled until the user opts in', () => {
    renderSurvey();

    expect(emailField()).toBeDisabled();
    expect(emailField()).not.toBeVisible();
  });

  test('opting in reveals, enables and focuses the email field', async () => {
    renderSurvey();

    await page.getByRole('checkbox', { name: 'Let us follow up by email' }).click();

    const field = page.getByRole('textbox', { name: 'Email address' });
    await expect.element(field).toHaveFocus();
    expect(field.element()).toBeEnabled();
    expect(field.element()).toBeVisible();
  });

  test('sends the address once the user has opted in', async () => {
    const { onSend } = renderSurvey();

    await page.getByRole('checkbox', { name: 'Let us follow up by email' }).click();
    await page.getByRole('textbox', { name: 'Email address' }).fill('reader@example.test');
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({ email: 'reader@example.test' });
  });

  test('opting back out drops the address the user had typed', async () => {
    const { onSend } = renderSurvey();

    const optIn = page.getByRole('checkbox', { name: 'Let us follow up by email' });
    await optIn.click();
    await page.getByRole('textbox', { name: 'Email address' }).fill('reader@example.test');
    await optIn.click();
    await page.getByRole('button', { name: 'Send & continue' }).click();

    expect(onSend).toHaveBeenCalledWith({});
  });

  test('skipping answers nothing and never sends', async () => {
    const { onSend, onSkip } = renderSurvey();

    await page.getByRole('radio', { name: 'Something else' }).click();
    await page.getByRole('button', { name: 'Skip' }).click();

    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  test('has no cancel affordance — both buttons continue the uninstall', () => {
    renderSurvey();

    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });
});
