import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { PeopleOption } from '@/components/PeopleChipsField';
import { PersonRow } from '@/components/PersonRow';
import { SettingsPersonCell } from './settings-person-cell';

describe.each([
  { label: 'SettingsPersonCell', Component: SettingsPersonCell },
  { label: 'PeopleOption', Component: PeopleOption },
  { label: 'PersonRow', Component: PersonRow },
])('$label', ({ Component }) => {
  test.each(['alex@example.test', '  ALEX@EXAMPLE.TEST  '])(
    'shows an email used as the name once: %s',
    (name) => {
      render(
        <Component avatar={null} name={name} detail="alex@example.test" tag={null} status={null} />,
      );

      expect(screen.getAllByText(/alex@example\.test/i)).toHaveLength(1);
    },
  );

  test('keeps the email below a distinct display name', () => {
    render(
      <Component
        avatar={null}
        name="Alex Rivera"
        detail="alex@example.test"
        tag={null}
        status={null}
      />,
    );

    expect(screen.getByText('Alex Rivera')).toBeVisible();
    expect(screen.getByText('alex@example.test')).toBeVisible();
  });
});

test('single-line and two-line settings cells keep the same height and center their avatars', () => {
  render(
    <div className="text-1sm">
      <div data-testid="email-cell">
        <SettingsPersonCell
          avatar={<span data-testid="email-avatar" className="size-7" />}
          name="alex@example.test"
          detail="alex@example.test"
          tag={null}
        />
      </div>
      <div data-testid="named-cell">
        <SettingsPersonCell
          avatar={<span data-testid="named-avatar" className="size-7" />}
          name="Sam Rivera"
          detail="sam@example.test"
          tag={null}
        />
      </div>
    </div>,
  );

  const emailAvatar = screen.getByTestId('email-avatar');
  const namedAvatar = screen.getByTestId('named-avatar');
  const emailCell = screen.getByTestId('email-cell');
  const namedCell = screen.getByTestId('named-cell');
  const emailRect = emailCell.getBoundingClientRect();
  const namedRect = namedCell.getBoundingClientRect();
  expect(emailRect.height).toBeGreaterThan(28);
  expect(emailRect.height).toBeCloseTo(namedRect.height, 1);
  for (const [avatar, cell] of [
    [emailAvatar, emailRect],
    [namedAvatar, namedRect],
  ] as const) {
    const rect = avatar.getBoundingClientRect();
    expect(rect.top + rect.height / 2).toBeCloseTo(cell.top + cell.height / 2);
  }
});
