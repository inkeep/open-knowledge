import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import { useSignedInAccount } from '@/cloud-web/shell-data';
import { reportPageAccountChanged } from '@/lib/brain-session-ended';
import { SETTINGS_API_ACCOUNT, type SettingsApiSignIn } from '@/lib/data/settings-api.test-helper';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { AccountProfileSection } from './AccountProfileSection';

type Account = PublicApiOutputs['me']['get'];

const GOOGLE_ACCOUNT: Account = {
  ...SETTINGS_API_ACCOUNT,
  name: 'Sam Rivera',
};

const EMAIL_CODE_ACCOUNT: Account = {
  ...SETTINGS_API_ACCOUNT,
  name: 'sam@example.com',
};

const PICTURE = 'https://localhost/avatars/sam.png';

const GOOGLE_SIGN_IN: SettingsApiSignIn = { name: 'Sam Rivera', image: PICTURE, customName: null };

const WITH_GOOGLE_PICTURE: Account = {
  ...GOOGLE_ACCOUNT,
  image: PICTURE,
  imageSource: 'sign_in',
};

const HIDDEN_PICTURE: Account = { ...WITH_GOOGLE_PICTURE, image: null, imageSource: 'default' };

async function servePicture() {
  await commands.servePathBytes({
    pathname: new URL(PICTURE).pathname,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#c33"/></svg>',
  });
  onTestFinished(() => commands.stopServingPathBytes());
}

function preview(): HTMLImageElement | null {
  return card().querySelector('img');
}

async function previewShows(src: string) {
  await waitFor(() => expect(preview()?.getAttribute('src')).toBe(src));
}

function picture(h: SettingsSectionHarness) {
  const account = h.fake.account;
  if (account === null) throw new Error('the fake has no signed-in account');
  return { imageSource: account.imageSource, image: account.image };
}

function SignedInProfile({ host }: { readonly host: SettingsWriteHost }) {
  const account = useSignedInAccount();
  const [opened, setOpened] = useState(0);
  if (account.data === undefined) return null;
  return (
    <>
      <button type="button" onClick={() => setOpened((count) => count + 1)}>
        Reopen profile
      </button>
      <AccountProfileSection
        key={opened}
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.userId }}
        account={account.data}
        location="your account"
        open={() => undefined}
      />
    </>
  );
}

function mountProfile(account: Account, signIn?: SettingsApiSignIn) {
  resetPageAccountForTests();
  endPageAccountChange();
  onTestFinished(resetPageAccountForTests);
  onTestFinished(endPageAccountChange);
  return mountSettingsSection(({ host }) => <SignedInProfile host={host} />, {
    account,
    ...(signIn === undefined ? {} : { signIn }),
    fetchWrapper: { onPageAccountChanged: reportPageAccountChanged },
  });
}

function card(): HTMLElement {
  return screen.getByRole('region', { name: 'Profile details' });
}

function editButton(): Promise<HTMLElement> {
  return screen.findByRole('button', { name: 'Edit name' });
}

function editor(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Edit name' });
}

async function openEditor(h: SettingsSectionHarness): Promise<HTMLInputElement> {
  await h.user.click(await editButton());
  const field = await screen.findByRole('textbox', { name: 'Name' });
  if (!(field instanceof HTMLInputElement)) throw new Error('the Name field is not an input');
  return field;
}

async function editorClosed() {
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit name' })).toBeNull());
}

async function retype(h: SettingsSectionHarness, field: HTMLInputElement, name: string) {
  await h.user.clear(field);
  await h.user.type(field, name);
}

async function save(h: SettingsSectionHarness) {
  await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
  await h.settled();
}

async function saveName(h: SettingsSectionHarness, name: string) {
  await retype(h, await openEditor(h), name);
  await save(h);
  await editorClosed();
}

function errorToasts() {
  return [
    ...document.querySelectorAll(
      '[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="error"]',
    ),
  ].map((toast) => ({
    text: toast.querySelector('[data-slot="notice-title"]')?.textContent ?? '',
    hiddenFromScreenReaders:
      toast.querySelector('[data-slot="notice-title"][aria-hidden="true"]') !== null,
  }));
}

function meUpdates(h: SettingsSectionHarness): unknown[] {
  return h.fake.requests
    .filter((request) => request.operation === 'me.update')
    .map((request) => JSON.parse(String(request.init.body)));
}

function holdUntilReleased(
  h: SettingsSectionHarness,
  operation: 'me.update' | 'me.get',
  phase: 'request' | 'answer' = 'answer',
) {
  const held = h.fake.hold(operation, { phase });
  onTestFinished(held.release);
  return held;
}

function meReads(h: SettingsSectionHarness): number {
  return h.fake.requests.filter((request) => request.operation === 'me.get').length;
}

function watchSignInClaims(): { stop: () => boolean } {
  const claims = () => card().textContent?.includes('From the account you last signed in with');
  let claimed = claims() === true;
  const observer = new MutationObserver(() => {
    if (claims() === true) claimed = true;
  });
  observer.observe(card(), { subtree: true, childList: true, characterData: true });
  return {
    stop: () => {
      observer.disconnect();
      return claimed;
    },
  };
}

function stored(h: SettingsSectionHarness) {
  const account = h.fake.account;
  if (account === null) throw new Error('the fake has no signed-in account');
  return { name: account.name, customName: h.fake.signIn.customName };
}

describe('Profile name', () => {
  test('shows the name, saves a chosen name, and clearing it brings the sign-in name back', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await editButton();
    expect(within(card()).getByText('Sam Rivera')).toBeVisible();

    const field = await openEditor(h);
    expect(field.value).toBe('Sam Rivera');
    expect(field).toHaveAttribute('autocomplete', 'nickname');
    await expect.element(field).toHaveFocus();
    const hint = 'Leave this blank to use the name from your sign-in.';
    expect(field).toHaveAccessibleDescription(hint);

    await retype(h, field, 'Sammy');
    await save(h);
    await editorClosed();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }]);
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
    expect(within(card()).getByText('Sammy')).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'Name set to Sammy' })).toBeVisible();
    await waitFor(async () => expect(await editButton()).toHaveFocus());

    const again = await openEditor(h);
    expect(again).toHaveAccessibleDescription(hint);
    await h.user.clear(again);
    await save(h);
    await editorClosed();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }, { name: '' }]);
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
    expect(within(card()).getByText('Sam Rivera')).toBeVisible();
    expect(
      await screen.findByRole('heading', { name: 'Name set to your sign-in name' }),
    ).toBeVisible();
  });

  test('Cancel and Escape drop what was typed, and the next edit starts from the saved name', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await retype(h, await openEditor(h), 'Sammy');
    await h.user.click(within(editor()).getByRole('button', { name: 'Cancel' }));
    await editorClosed();

    const reopened = await openEditor(h);
    expect(reopened.value).toBe('Sam Rivera');
    await retype(h, reopened, 'Sammy');
    await h.user.keyboard('{Escape}');
    await editorClosed();

    expect(meUpdates(h)).toEqual([]);
    expect((await openEditor(h)).value).toBe('Sam Rivera');
  });

  test('saving an unchanged name closes the dialog and sends nothing', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await openEditor(h);
    await save(h);
    await editorClosed();
    expect(meUpdates(h)).toEqual([]);
    expect(screen.queryByRole('heading', { name: /^Name set to/ })).toBeNull();
  });

  test('Enter saves, a second Enter sends nothing more, and a save in progress cannot be dismissed', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'Sammy');
    const held = h.fake.hold('me.update', { phase: 'request' });
    await h.user.keyboard('{Enter}');
    await held.reached;
    await h.user.keyboard('{Enter}');
    expect(editor()).not.toHaveAttribute('data-closed');
    await h.user.keyboard('{Escape}');
    expect(editor()).not.toHaveAttribute('data-closed');
    expect(within(editor()).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(within(editor()).getByRole('button', { name: 'Cancel' })).toBeDisabled();

    held.release();
    await h.settled();
    await editorClosed();
    expect(meUpdates(h)).toEqual([{ name: 'Sammy' }]);
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
  });

  test('a save the server refuses keeps the dialog and the typed name, says so inside it, and can be tried again', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'Sammy');
    h.fake.failNext('me.update', { status: 503 });
    await save(h);

    expect(within(editor()).getByRole('alert')).toHaveTextContent(
      "Couldn't save the changes. Try again.",
    );
    expect(field.value).toBe('Sammy');
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
    await waitFor(() =>
      expect(errorToasts()).toEqual([
        { text: "Couldn't save the changes. Try again.", hiddenFromScreenReaders: true },
      ]),
    );

    await save(h);
    await editorClosed();
    expect(stored(h)).toEqual({ name: 'Sammy', customName: 'Sammy' });
  });

  test('a failure does not follow the person into the next edit', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    await retype(h, await openEditor(h), 'Sammy');
    h.fake.failNext('me.update', { status: 500 });
    await save(h);
    await h.user.click(within(editor()).getByRole('button', { name: 'Cancel' }));
    await editorClosed();

    const reopened = await openEditor(h);
    expect(reopened.value).toBe('Sam Rivera');
    expect(within(editor()).queryByRole('alert')).toBeNull();
  });

  const NAMED_SAMMY: [Account, SettingsApiSignIn] = [
    { ...GOOGLE_ACCOUNT, name: 'Sammy' },
    { name: 'Sam Rivera', image: null, customName: 'Sammy' },
  ];
  const SIGN_IN_NAME = { name: 'Sam Rivera', customName: null };
  const CHOSEN_NAME = { name: 'Sammy', customName: 'Sammy' };

  test.each([
    { change: 'set', applied: true, before: SIGN_IN_NAME, typed: 'Sammy', after: CHOSEN_NAME },
    { change: 'set', applied: false, before: SIGN_IN_NAME, typed: 'Sammy', after: SIGN_IN_NAME },
    { change: 'clear', applied: true, before: CHOSEN_NAME, typed: '', after: SIGN_IN_NAME },
    { change: 'clear', applied: false, before: CHOSEN_NAME, typed: '', after: CHOSEN_NAME },
  ])(
    'a lost answer to a $change is settled by reading the account back (applied: $applied)',
    async ({ applied, before, typed, after }) => {
      const h =
        before.customName === null ? mountProfile(GOOGLE_ACCOUNT) : mountProfile(...NAMED_SAMMY);
      const field = await openEditor(h);
      await h.user.clear(field);
      if (typed !== '') await h.user.type(field, typed);
      h.fake.failNext('me.update', { answer: 'none', applied });
      await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));

      if (applied) {
        await h.settled();
        await editorClosed();
        expect(within(card()).getByText(after.name)).toBeVisible();
      } else {
        await waitFor(() =>
          expect(within(editor()).getByRole('alert')).toHaveTextContent(
            "Couldn't save the changes. Try again.",
          ),
        );
      }
      expect(stored(h)).toEqual(after);
    },
  );

  test('clearing a custom name works when the email it falls back to is longer than a name may be', async () => {
    const email = `${'a'.repeat(60)}@${'b'.repeat(60)}.example.com`;
    const h = mountProfile(
      { ...EMAIL_CODE_ACCOUNT, email, name: 'Sam' },
      { name: email, image: null, customName: 'Sam' },
    );
    await h.user.clear(await openEditor(h));
    await save(h);
    await editorClosed();
    expect(stored(h)).toEqual({ name: email, customName: null });
  });

  test('typing the sign-in name back leaves the server to clear the custom name', async () => {
    const h = mountProfile(
      { ...GOOGLE_ACCOUNT, name: 'Sammy' },
      { name: 'Sam Rivera', image: null, customName: 'Sammy' },
    );
    await saveName(h, ' Sam Rivera ');
    expect(meUpdates(h)).toEqual([{ name: 'Sam Rivera' }]);
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
  });

  test('refuses a name longer than 120 characters on the field, without sending it', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'x'.repeat(121));
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    expect(
      await within(editor()).findByText('Keep the name to 120 characters or fewer.'),
    ).toBeVisible();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(meUpdates(h)).toEqual([]);
    expect(stored(h)).toEqual({ name: 'Sam Rivera', customName: null });
  });

  test('refuses hidden formatting characters on the field, without saving them', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    await retype(h, field, 'Evil\u202Egnp.exe');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    expect(
      await within(editor()).findByText(
        'Use visible characters, with no line breaks or hidden formatting characters.',
      ),
    ).toBeVisible();
    expect(meUpdates(h)).toEqual([]);
  });

  test('a save from a page bound to one account changes nothing when another account has signed in', async () => {
    const h = mountProfile(GOOGLE_ACCOUNT);
    const field = await openEditor(h);
    const kim = {
      ...GOOGLE_ACCOUNT,
      userId: 'user_settings_other_000000000000000',
      name: 'Kim Lee',
    };
    h.fake.account = kim;
    await retype(h, field, 'Sammy');
    await save(h);
    await editorClosed();
    expect(h.fake.account).toEqual(kim);
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'me.update')
        .map((request) =>
          new Headers(request.init.headers).get('openknowledge-expected-principal-id'),
        ),
    ).toEqual([GOOGLE_ACCOUNT.userId]);
  });
});

describe('Profile picture', () => {
  test('Use default picture saves at once, stores no picture and shows the initial', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    expect(within(card()).getByText('Profile picture')).toBeVisible();
    expect(within(card()).getByText('From the account you last signed in with')).toBeVisible();
    await previewShows(PICTURE);

    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    expect(preview()).toBeNull();
    expect(within(card()).getByText('S')).toBeVisible();
    await h.settled();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }]);
    expect(picture(h)).toEqual({ imageSource: 'default', image: null });
    expect(await screen.findByText('Using default picture')).toBeVisible();
    expect(within(card()).getByRole('button', { name: 'Use your sign-in picture' })).toBeVisible();
  });

  test('while Use your sign-in picture saves, the row shows it saving and never claims the sign-in picture', async () => {
    await servePicture();
    const h = mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    const held = holdUntilReleased(h, 'me.update');
    const claims = watchSignInClaims();
    await h.user.click(within(card()).getByRole('button', { name: 'Use your sign-in picture' }));
    await held.reached;

    const saving = within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(saving).toHaveAttribute('aria-disabled', 'true');
    expect(saving).toHaveFocus();
    expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();
    expect(within(card()).queryByRole('button', { name: 'Use default picture' })).toBeNull();
    expect(preview()).toBeNull();

    await h.user.keyboard('{Enter}');
    expect(meUpdates(h)).toEqual([{ imageSource: 'sign_in' }]);
    expect(claims.stop()).toBe(false);

    held.release();
    await h.settled();
  });

  test('once Use your sign-in picture is answered, the saving row shows the picture from the answer', async () => {
    await servePicture();
    const h = mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    const reads = meReads(h);
    const held = holdUntilReleased(h, 'me.update');
    await h.user.click(within(card()).getByRole('button', { name: 'Use your sign-in picture' }));
    await held.reached;
    expect(
      within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
    ).toHaveAttribute('aria-busy', 'true');

    held.release();
    await previewShows(PICTURE);
    await h.settled();

    expect(meReads(h)).toBe(reads);
    expect(within(card()).getByText('From the account you last signed in with')).toBeVisible();
    const remove = within(card()).getByRole('button', { name: 'Use default picture' });
    expect(remove).toHaveFocus();
    expect(remove).not.toHaveAttribute('aria-busy', 'true');
    expect(meUpdates(h)).toEqual([{ imageSource: 'sign_in' }]);
    expect(picture(h)).toEqual({ imageSource: 'sign_in', image: PICTURE });
    expect(await screen.findByText('Using your sign-in picture')).toBeVisible();
  });

  test.each([
    { applied: true, note: 'From the account you last signed in with', shown: PICTURE },
    { applied: false, note: 'Hidden, so people see your initial', shown: null },
  ])(
    'a lost answer to Use your sign-in picture keeps the row saving until the account is read back (applied: $applied)',
    async ({ applied, note, shown }) => {
      await servePicture();
      const h = mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
      await editButton();
      h.fake.failNext('me.update', { answer: 'none', applied });
      const readBack = holdUntilReleased(h, 'me.get', 'request');
      const claims = watchSignInClaims();
      await h.user.click(within(card()).getByRole('button', { name: 'Use your sign-in picture' }));
      await readBack.reached;

      expect(
        within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
      ).toHaveAttribute('aria-busy', 'true');
      expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();
      expect(claims.stop()).toBe(false);

      readBack.release();
      await h.settled();
      expect(within(card()).getByText(note)).toBeVisible();
      if (shown === null) {
        expect(preview()).toBeNull();
        expect(
          within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
        ).not.toHaveAttribute('aria-busy', 'true');
        expect(await screen.findByText('There was a problem')).toBeVisible();
      } else {
        await previewShows(shown);
        expect(await screen.findByText('Using your sign-in picture')).toBeVisible();
      }
      expect(picture(h)).toEqual(
        applied
          ? { imageSource: 'sign_in', image: PICTURE }
          : { imageSource: 'default', image: null },
      );
    },
  );

  test('the picture button keeps focus through each choice', async () => {
    const h = mountProfile(WITH_GOOGLE_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    expect(within(card()).getByRole('button', { name: 'Use your sign-in picture' })).toHaveFocus();
    expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();
    await h.settled();

    const held = holdUntilReleased(h, 'me.update');
    await h.user.keyboard('{Enter}');
    await held.reached;
    expect(within(card()).getByRole('button', { name: 'Use your sign-in picture' })).toHaveFocus();
    held.release();
    await h.settled();
    expect(within(card()).getByRole('button', { name: 'Use default picture' })).toHaveFocus();
    expect(within(card()).getByText('From the account you last signed in with')).toBeVisible();
  });

  test('pressing Use your sign-in picture while Use default picture still saves shows saving until its own answer', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    await previewShows(PICTURE);
    const hidden = holdUntilReleased(h, 'me.update');
    const shown = holdUntilReleased(h, 'me.update');
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await hidden.reached;
    const claims = watchSignInClaims();
    await h.user.keyboard('{Enter}');

    const saving = () => within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving()).toHaveAttribute('aria-busy', 'true');
    expect(saving()).toHaveFocus();
    expect(within(card()).getByText('Hidden, so people see your initial')).toBeVisible();

    hidden.release();
    await shown.reached;
    expect(saving()).toHaveAttribute('aria-busy', 'true');
    expect(saving()).toHaveFocus();
    expect(claims.stop()).toBe(false);

    shown.release();
    await previewShows(PICTURE);
    await h.settled();
    expect(within(card()).getByRole('button', { name: 'Use default picture' })).toHaveFocus();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }, { imageSource: 'sign_in' }]);
  });

  test('a profile reopened while both picture choices still save keeps showing saving', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    await previewShows(PICTURE);
    const hidden = holdUntilReleased(h, 'me.update');
    const shown = holdUntilReleased(h, 'me.update');
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await hidden.reached;
    await h.user.keyboard('{Enter}');

    await h.user.click(screen.getByRole('button', { name: 'Reopen profile' }));
    const claims = watchSignInClaims();
    const saving = within(card()).getByRole('button', { name: 'Use your sign-in picture' });
    expect(saving).toHaveAttribute('aria-busy', 'true');
    expect(within(card()).queryByRole('button', { name: 'Use default picture' })).toBeNull();

    hidden.release();
    await shown.reached;
    expect(
      within(card()).getByRole('button', { name: 'Use your sign-in picture' }),
    ).toHaveAttribute('aria-busy', 'true');
    expect(claims.stop()).toBe(false);

    shown.release();
    await previewShows(PICTURE);
    await h.settled();
    expect(meUpdates(h)).toEqual([{ imageSource: 'default' }, { imageSource: 'sign_in' }]);
  });

  test('a person who hid their picture is offered the sign-in picture back', async () => {
    mountProfile(HIDDEN_PICTURE, GOOGLE_SIGN_IN);
    await editButton();
    expect(within(card()).getByRole('button', { name: 'Use your sign-in picture' })).toBeVisible();
    expect(within(card()).queryByRole('button', { name: 'Use default picture' })).toBeNull();
    expect(within(card()).queryByText('From the account you last signed in with')).toBeNull();
  });

  test('a change the server refuses goes back to the saved picture and says so', async () => {
    await servePicture();
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    await previewShows(PICTURE);
    h.fake.failNext('me.update', { status: 503 });
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await h.settled();
    expect(await screen.findByText('Not saved')).toBeVisible();
    expect(picture(h)).toEqual({ imageSource: 'sign_in', image: PICTURE });
    await previewShows(PICTURE);
    expect(within(card()).getByRole('button', { name: 'Use default picture' })).toBeVisible();
  });

  test.each([
    {
      label: 'an email-code account',
      account: { ...EMAIL_CODE_ACCOUNT, image: null, imageSource: null },
    },
    {
      label: 'an account whose latest sign-in gave no picture',
      account: { ...GOOGLE_ACCOUNT, image: null, imageSource: null },
    },
    {
      label: 'an image source the page does not know, even with a picture',
      account: { ...WITH_GOOGLE_PICTURE, imageSource: 'uploaded' },
    },
  ])('$label has no picture to change, so the row is not shown', async ({ account }) => {
    mountProfile(account);
    await editButton();
    expect(within(card()).queryByText('Profile picture')).toBeNull();
    expect(preview()).toBeNull();
    expect(within(card()).getByText('Name')).toBeVisible();
  });

  test('a picture change from a page bound to one account changes nothing when another account has signed in', async () => {
    const h = mountProfile(WITH_GOOGLE_PICTURE);
    await editButton();
    const kim = {
      ...WITH_GOOGLE_PICTURE,
      userId: 'user_settings_other_000000000000000',
      name: 'Kim Lee',
    };
    h.fake.account = kim;
    await h.user.click(within(card()).getByRole('button', { name: 'Use default picture' }));
    await h.settled();
    expect(h.fake.account).toEqual(kim);
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'me.update')
        .map((request) =>
          new Headers(request.init.headers).get('openknowledge-expected-principal-id'),
        ),
    ).toEqual([GOOGLE_ACCOUNT.userId]);
  });
});

describe('Profile email', () => {
  test('is shown as a value with nothing to edit', async () => {
    mountProfile(GOOGLE_ACCOUNT);
    await editButton();
    expect(within(card()).getByText('Email')).toBeVisible();
    expect(within(card()).getByText('sam@example.com')).toBeVisible();
    expect(within(card()).queryByRole('button', { name: /email/i })).toBeNull();
    expect(within(card()).queryByRole('textbox')).toBeNull();
  });
});
