import { assert, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SectionUnavailable } from '@/cloud-web/SettingsPages';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import {
  deviceBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { LocalBrainGeneralSection } from './LocalBrainGeneralSection';

const BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';
function mountGeneral() {
  return mountSettingsSection(
    () => (
      <LocalBrainGeneralSection
        location="Field notes"
        open={() => undefined}
        unavailable={(problem) => <SectionUnavailable {...problem} />}
      />
    ),
    {
      brain: deviceBrainIdentity(BRAIN_ID),
      localBrain: {
        kind: 'local',
        id: BRAIN_ID,
        name: 'Journal',
        description: '',
        folder: '/brains/Field notes',
      },
    },
  );
}
const details = page.getByRole('region', { name: 'Brain details' });
const dialog = page.getByRole('dialog', { name: 'Edit name' });
const field = dialog.getByRole('textbox', { name: 'Name' });

async function press(button: ReturnType<typeof page.getByRole>) {
  await expect.element(button).toBeEnabled();
  button.element().focus();
  await userEvent.keyboard('{Enter}');
}
async function editName() {
  await press(details.getByRole('button', { name: 'Edit name' }));
  await expect.element(field).toHaveFocus();
}

test('the loading section gives way to the stored brain name', async () => {
  const h = mountGeneral();
  const held = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(held.release);
  await held.reached;
  await expect.element(page.getByText('Loading', { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText('Journal')).not.toBeInTheDocument();
  held.release();
  await expect.element(details.getByText('Journal')).toBeVisible();
  await expect.element(details.getByText('Name', { exact: true })).toBeVisible();
  await expect.element(details.getByRole('button', { name: 'Edit name' })).toBeVisible();
  await expect.element(details.getByText('Description', { exact: true })).toBeVisible();
  await expect.element(details.getByText('No description')).toBeVisible();
  await expect.element(details.getByRole('button', { name: 'Edit description' })).toBeVisible();
});

test('a keyboard description edit sends only the trimmed description, confirms it, and saving it empty removes it', async () => {
  const h = mountGeneral();
  const describe = page.getByRole('dialog', { name: 'Edit description' });
  const text = describe.getByRole('textbox', { name: 'Description' });
  await press(details.getByRole('button', { name: 'Edit description' }));
  await expect.element(text).toHaveFocus();
  await text.fill('  Bird counts from the north ridge  ');
  await userEvent.keyboard('{Enter}');
  await expect.element(describe).not.toBeInTheDocument();
  await expect.element(details.getByText('Bird counts from the north ridge')).toBeVisible();
  await expect.element(page.getByText('Description saved')).toBeVisible();
  await press(details.getByRole('button', { name: 'Edit description' }));
  await text.fill('');
  await userEvent.keyboard('{Enter}');
  await expect.element(describe).not.toBeInTheDocument();
  await expect.element(details.getByText('No description')).toBeVisible();
  await expect.element(page.getByText('Description removed')).toBeVisible();
  expect(updates(h).map(({ params, body }) => ({ params, body }))).toEqual([
    { params: { brainId: 'local' }, body: { description: 'Bird counts from the north ridge' } },
    { params: { brainId: 'local' }, body: { description: '' } },
  ]);
});

test('a description over 300 characters is refused in the dialog and nothing is sent', async () => {
  const h = mountGeneral();
  const describe = page.getByRole('dialog', { name: 'Edit description' });
  await press(details.getByRole('button', { name: 'Edit description' }));
  await describe.getByRole('textbox', { name: 'Description' }).fill('a'.repeat(301));
  await userEvent.keyboard('{Enter}');
  await expect
    .element(describe.getByText('Keep the description to 300 characters or fewer.'))
    .toBeVisible();
  expect(updates(h)).toHaveLength(0);
});

test('a brain whose server was built before descriptions shows no Description row', async () => {
  const h = mountGeneral();
  const held = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(held.release);
  await held.reached;
  h.fake.replaceEveryAnswer('brains.get', {
    kind: 'local',
    id: BRAIN_ID,
    name: 'Journal',
    alias: null,
    folder: '/brains/Field notes',
  });
  held.release();
  await expect.element(details.getByText('Journal')).toBeVisible();
  await expect.element(details.getByRole('button', { name: 'Edit name' })).toBeVisible();
  await expect.element(details.getByText('Description', { exact: true })).not.toBeInTheDocument();
  await expect
    .element(details.getByRole('button', { name: 'Edit description' }))
    .not.toBeInTheDocument();
});

test('a failed read offers another try and then shows the stored name', async () => {
  const h = mountGeneral();
  h.fake.failNext('brains.get', { status: 503 });
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent("This section couldn't be loaded.");
  await press(page.getByRole('button', { name: 'Try again' }));
  await expect.element(details.getByText('Journal')).toBeVisible();
});

test('the name field explains an empty name and a name over the limit', async () => {
  const h = mountGeneral();
  await editName();
  await field.fill(' ');
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog.getByText('Enter a brain name.')).toBeVisible();
  await field.fill('a'.repeat(121));
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog.getByText('Keep the name to 120 characters or fewer.')).toBeVisible();
  expect(updates(h)).toHaveLength(0);
});

function updates(h: ReturnType<typeof mountGeneral>) {
  return h.fake.requests.filter(({ operation }) => operation === 'brains.update');
}

test('a keyboard rename sends only the trimmed name to the brain and confirms it', async () => {
  const h = mountGeneral();
  await editName();
  await expect.element(field).toHaveValue('Journal');
  await field.fill('  Field guide  ');
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(details.getByText('Field guide')).toBeVisible();
  await expect.element(page.getByText('Name set to Field guide')).toBeVisible();
  expect(updates(h).map(({ scope, params, body }) => ({ scope, params, body }))).toEqual([
    { scope: 'project', params: { brainId: 'local' }, body: { name: 'Field guide' } },
  ]);
});

test('saving the same name after trimming closes without a rename', async () => {
  const h = mountGeneral();
  await editName();
  await field.fill(' Journal ');
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog).not.toBeInTheDocument();
  expect(updates(h)).toHaveLength(0);
});

test('a pending rename holds the dialog open and sends only once', async () => {
  const h = mountGeneral();
  await editName();
  const held = h.fake.hold('brains.update', { phase: 'request' });
  onTestFinished(held.release);
  await field.fill('Guide');
  await userEvent.keyboard('{Enter}');
  await held.reached;
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await userEvent.keyboard('{Enter}{Escape}');
  await expect.element(dialog.getByRole('button', { name: 'Close' })).toBeDisabled();
  held.release();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(updates(h)).toHaveLength(1);
});

const TRY_AGAIN = "Couldn't save the changes. Try again.";
const UNCONFIRMED = "Couldn't confirm the change. Check the brain's details before trying again.";

test('a busy brain keeps the draft and asks the person to try again', async () => {
  const h = mountGeneral();
  h.fake.failNext('brains.update', { status: 503 });
  await editName();
  await field.fill('Guide');
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(TRY_AGAIN);
  await expect.element(field).toHaveValue('Guide');
});

test('an unanswered rename confirmed by the brain closes and shows the saved name', async () => {
  const h = mountGeneral();
  h.fake.failNext('brains.update', { answer: 'none', applied: true });
  await editName();
  await field.fill('Guide');
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(details.getByText('Guide')).toBeVisible();
  await expect.element(page.getByText('Name set to Guide')).toBeVisible();
  expect(updates(h)).toHaveLength(1);
});

test('an unanswered rename keeps the draft and updates its notice when a later read settles it', async () => {
  const h = mountGeneral();
  h.fake.failNext('brains.update', { answer: 'none', applied: false });
  await editName();
  const first = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(first.release);
  await field.fill('Guide');
  await userEvent.keyboard('{Enter}');
  await first.reached;
  const later = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(later.release);
  first.release();
  await later.reached;
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(UNCONFIRMED);
  const title = page.getByRole('heading', { includeHidden: true }).filter({ hasText: UNCONFIRMED });
  await expect.element(title).toHaveTextContent(UNCONFIRMED);
  const notice = shownNoticeCards().find((card) => card.contains(title.element()));
  assert(notice);
  later.release();
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(TRY_AGAIN);
  await expect.element(notice).toHaveTextContent(TRY_AGAIN);
  expect(shownNoticeCards()).toEqual([notice]);
  await expect.element(field).toHaveValue('Guide');
  expect(updates(h)).toHaveLength(1);
});

test('an unanswered rename whose confirming read also goes unanswered keeps the draft and asks to try again once a later read shows it was not saved', async () => {
  const h = mountGeneral();
  h.fake.failNext('brains.update', { answer: 'none', applied: false });
  await editName();
  h.fake.failNext('brains.get', { answer: 'none', applied: false });
  const confirming = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(confirming.release);
  await field.fill('Guide');
  await userEvent.keyboard('{Enter}');
  await confirming.reached;
  const later = h.fake.hold('brains.get', { phase: 'request' });
  onTestFinished(later.release);
  confirming.release();
  await later.reached;
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(UNCONFIRMED);
  await expect.element(field).toHaveValue('Guide');
  later.release();
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(TRY_AGAIN);
  await expect.element(field).toHaveValue('Guide');
  expect(updates(h)).toHaveLength(1);
});
