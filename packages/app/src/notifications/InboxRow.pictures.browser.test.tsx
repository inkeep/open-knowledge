import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { InboxRow } from './InboxRow';
import { inboxEntries } from './inbox-entries';
import { agentCredit, inboxRow, personCredit } from './notifications-api.test-helper';

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const BROKEN_PICTURE = 'data:image/png;base64,bm90IGEgcGljdHVyZQ==';
const ALEX = 'user_alex_000000000000000000000';
const PRIYA = 'user_priya_00000000000000000000';

afterEach(cleanup);

type Actor = WriterCredit;

function rowAbout(key: string, actor: Actor) {
  const [entry] = inboxEntries(
    inboxRow({ subject: { kind: 'comment_thread', id: key }, actors: [actor] }),
  );
  if (entry === undefined) throw new Error('the row has no notification');
  return entry;
}

function showRows(rows: Readonly<Record<string, Actor>>) {
  renderWithI18n(
    <div>
      {Object.entries(rows).map(([key, actor]) => (
        <InboxRow
          key={key}
          entry={rowAbout(key, actor)}
          entryKey={key}
          now={Date.now()}
          target={{ kind: 'inert' }}
          onMarkRead={() => {}}
        />
      ))}
    </div>,
  );
}

function row(key: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-entry-key="${key}"]`);
  if (found === null) throw new Error(`no row ${key}`);
  return found;
}

function avatarOf(key: string): HTMLElement {
  const avatar = row(key).querySelector<HTMLElement>('[data-slot="avatar"]');
  if (avatar === null) throw new Error(`no avatar in row ${key}`);
  return avatar;
}

function shownPicture(key: string): Promise<HTMLImageElement> {
  return waitFor(() => {
    const picture = avatarOf(key).querySelector('img');
    if (picture === null) throw new Error(`no picture in row ${key} yet`);
    return picture;
  });
}

async function brokenPictureFails(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = new Image();
    probe.onerror = () => resolve();
    probe.onload = () => reject(new Error('the broken picture loaded'));
    probe.src = BROKEN_PICTURE;
  });
}

describe('an inbox row', () => {
  test('shows the picture of the person who acted, without a referrer, in place of their initial', async () => {
    showRows({ alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }) });

    const picture = await shownPicture('alex');
    expect(picture.getAttribute('src')).toBe(PICTURE);
    expect(picture.referrerPolicy).toBe('no-referrer');
    expect(avatarOf('alex').textContent).toBe('');
  });

  test('shows the initial of a person who shows no picture, or whose picture fails to load', async () => {
    await brokenPictureFails();
    showRows({
      alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
      priya: personCredit({ userId: PRIYA, name: 'Priya' }),
      dana: personCredit({ userId: 'user_dana', name: 'Dana', image: BROKEN_PICTURE }),
    });

    await shownPicture('alex');
    await brokenPictureFails();
    expect(avatarOf('priya').querySelector('img')).toBeNull();
    expect(avatarOf('priya').textContent).toBe('P');
    expect(avatarOf('dana').querySelector('img')).toBeNull();
    expect(avatarOf('dana').textContent).toBe('D');
  });

  test('keeps the agent mark for an agent, not the picture of the person who asked it', async () => {
    showRows({
      alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
      agent: agentCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
    });

    await shownPicture('alex');
    expect(avatarOf('agent').querySelector('img')).toBeNull();
    expect(avatarOf('agent').querySelector('svg title')?.textContent).toBe('Claude icon');
  });
});
