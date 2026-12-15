import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { NewLocalBrainInput } from './CreateBrainDialog';

const PARENT = '/Users/test/Projects';
const BRAIN_NAME = 'Runtime Project';
const SECOND_PARENT = '/Users/test/OtherProjects';

function makeBridge() {
  let pickedParent: string | null = PARENT;
  let defaultRootImpl = (): Promise<string> => Promise.resolve(PARENT);
  let checkImpl = async (_request: BrainCreateCheckRequest): Promise<BrainCreateCheckAnswer> => ({
    kind: 'free',
  });
  let createImpl = (): Promise<void> => Promise.resolve();
  const openFolderArgs: unknown[] = [];
  const checkCalls: BrainCreateCheckRequest[] = [];
  const bannerCalls: string[] = [];
  const createCalls: NewLocalBrainInput[] = [];

  const bridge = {
    fs: {
      defaultProjectsRoot: vi.fn(() => defaultRootImpl()),
    },
    dialog: {
      openFolder: vi.fn((options?: unknown) => {
        openFolderArgs.push(options);
        return Promise.resolve(pickedParent);
      }),
    },
    project: {
      recordCreateNewBannerShown: vi.fn((banner: string) => {
        bannerCalls.push(banner);
        return Promise.resolve();
      }),
    },
  } as unknown as OkDesktopBridge;
  const createBrain = vi.fn((input: NewLocalBrainInput) => {
    createCalls.push(input);
    return createImpl();
  });
  const checkCreate = (request: BrainCreateCheckRequest) => {
    checkCalls.push(request);
    return checkImpl(request);
  };

  return {
    bridge,
    createBrain,
    checkCreate,
    bannerCalls,
    createCalls,
    checkCalls,
    openFolderArgs,
    setPickedParent: (next: string | null) => {
      pickedParent = next;
    },
    setDefaultProjectsRootImpl: (next: () => Promise<string>) => {
      defaultRootImpl = next;
    },
    setCheckImpl: (next: (request: BrainCreateCheckRequest) => Promise<BrainCreateCheckAnswer>) => {
      checkImpl = next;
    },
    setCreateImpl: (next: () => Promise<void>) => {
      createImpl = next;
    },
  };
}

async function renderDialog(stub = makeBridge()) {
  const onOpenChange = vi.fn(() => {});
  renderWithI18n(
    <>
      <BaseToaster />
      <CreateBrainDialog
        open={true}
        onOpenChange={onOpenChange}
        bridge={stub.bridge}
        checkCreate={stub.checkCreate}
        createBrain={stub.createBrain}
        shownBrain={null}
        brainName={() => null}
        openBrain={() => {}}
      />
    </>,
  );
  await screen.findByTestId('create-project-dialog');
  return { ...stub, onOpenChange };
}

async function waitForLocationHydrate(expected = PARENT) {
  await waitFor(
    () => {
      expect(screen.getByTestId('create-location-display').textContent).toContain(expected);
    },
    { timeout: 2000 },
  );
}

async function typeBrainName(value: string) {
  const input = screen.getByTestId('create-name') as HTMLInputElement;
  fireEvent.change(input, { target: { value } });
}

async function waitForSubmitEnabled() {
  await waitFor(
    () => {
      expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(false);
    },
    { timeout: 2000 },
  );
}

const { CreateBrainError, CreateBrainDialog } = await import('./CreateBrainDialog');

describe('CreateBrainDialog runtime wiring', () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    toast.clearAll();
    cleanup();
  });

  test('the form wires Cancel and Create, and creates the brain with no AI tools', async () => {
    const stub = await renderDialog();

    const form = screen.getByTestId('create-project-form') as HTMLFormElement;
    const cancel = screen.getByTestId('create-cancel') as HTMLButtonElement;
    const submit = screen.getByTestId('create-submit') as HTMLButtonElement;
    const browse = screen.getByTestId('create-browse') as HTMLButtonElement;
    const nameInput = screen.getByTestId('create-name') as HTMLInputElement;

    expect(cancel.type).toBe('button');
    expect(submit.type).toBe('submit');
    expect(submit.getAttribute('form')).toBe(form.id);
    expect(browse.type).toBe('button');
    expect(nameInput.tagName).toBe('INPUT');

    const formInputs = Array.from(
      form.querySelectorAll('input, button, [role="checkbox"], [role="radio"]'),
    ) as HTMLElement[];
    const nameIndex = formInputs.indexOf(nameInput);
    const browseIndex = formInputs.indexOf(browse);
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(browseIndex).toBeGreaterThan(nameIndex);

    await waitForLocationHydrate();

    expect(screen.queryByTestId('create-advanced-trigger')).toBeNull();

    fireEvent.click(cancel);
    expect(stub.onOpenChange).toHaveBeenCalledWith(false);
    expect(stub.createCalls).toEqual([]);

    await typeBrainName(BRAIN_NAME);
    await waitForSubmitEnabled();

    fireEvent.click(submit);

    await waitFor(() => {
      expect(stub.createCalls).toHaveLength(1);
    });
    const submitted = stub.createCalls[0];
    expect(submitted?.parent).toBe(PARENT);
    expect(submitted?.name).toBe(BRAIN_NAME);
    expect(submitted?.editors).toEqual([]);
    expect(stub.onOpenChange).toHaveBeenLastCalledWith(false);
  });

  test('the dialog has no AI-tools field', async () => {
    await renderDialog();
    await waitForLocationHydrate();

    expect(screen.queryByTestId('create-editors-checkbox')).toBeNull();
    expect(screen.queryByText('Connect your AI tools to this brain')).toBeNull();
  });

  test('Location hydrates from defaultProjectsRoot and Browse picks a fresh parent', async () => {
    const stub = await renderDialog();

    await waitForLocationHydrate();
    const displayInitial = screen.getByTestId('create-location-display').textContent ?? '';
    expect(displayInitial).toContain(PARENT);

    stub.setPickedParent(SECOND_PARENT);
    fireEvent.click(screen.getByTestId('create-browse'));
    await waitFor(
      () => {
        expect(screen.getByTestId('create-location-display').textContent).toContain(SECOND_PARENT);
      },
      { timeout: 2000 },
    );
    expect((screen.getByTestId('create-name') as HTMLInputElement).value).toBe('');

    expect(stub.openFolderArgs.at(-1)).toEqual({ defaultPath: PARENT });
  });

  test('live caption shows "Will be created at: <location>/<sanitized>" while name non-empty', async () => {
    await renderDialog();
    await waitForLocationHydrate();

    const caption = screen.getByTestId('create-target-caption');
    expect(caption.textContent ?? '').toBe('');

    await typeBrainName('Plant Care');
    await waitFor(
      () => {
        expect(screen.getByTestId('create-target-caption').textContent).toContain(
          `${PARENT}/Plant Care`,
        );
      },
      { timeout: 2000 },
    );

    await typeBrainName('');
    await waitFor(
      () => {
        expect(screen.getByTestId('create-target-caption').textContent ?? '').toBe('');
      },
      { timeout: 2000 },
    );
  });

  test('Create stays enabled with an empty name; click toasts hint and does not submit', async () => {
    const stub = await renderDialog();
    await waitForLocationHydrate();

    const submit = screen.getByTestId('create-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    const notices = screen.getByRole('region', { name: 'Notifications', hidden: true });
    expect(await within(notices).findByText('Enter a brain name')).toBeVisible();
    expect(stub.createCalls).toEqual([]);
    expect(stub.onOpenChange).not.toHaveBeenCalled();
  });

  test('name resolving to a non-empty folder shows inline name-taken error and disables Create', async () => {
    const stub = makeBridge();
    const TAKEN_NAME = 'Existing Notes';
    stub.setCheckImpl(async (request) =>
      request.name === TAKEN_NAME ? { kind: 'target-not-empty' } : { kind: 'free' },
    );
    await renderDialog(stub);
    await waitForLocationHydrate();

    await typeBrainName(TAKEN_NAME);

    await waitFor(
      () => {
        expect(screen.queryByTestId('create-name-error-taken')).not.toBeNull();
        expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(true);
      },
      { timeout: 2000 },
    );
    expect(screen.queryByTestId('create-subfolder-rescue')).toBeNull();
    await waitFor(() => expect(stub.bannerCalls).toContain('nonempty'));

    await typeBrainName('Fresh Name');
    await waitFor(
      () => {
        expect(screen.queryByTestId('create-name-error-taken')).toBeNull();
      },
      { timeout: 2000 },
    );
  });

  test('name that sanitizes to empty shows inline sanitize-erased error and disables Create', async () => {
    await renderDialog();
    await waitForLocationHydrate();

    await typeBrainName('....');
    await waitFor(
      () => {
        expect(screen.queryByTestId('create-name-error-erased')).not.toBeNull();
        expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(true);
      },
      { timeout: 2000 },
    );
  });

  test('name field a11y: aria-invalid and aria-describedby compose the validation announcement', async () => {
    const stub = makeBridge();
    const TAKEN = 'Existing Notes';
    stub.setCheckImpl(async (request) =>
      request.name === TAKEN ? { kind: 'target-not-empty' } : { kind: 'free' },
    );
    await renderDialog(stub);
    await waitForLocationHydrate();

    const nameInput = screen.getByTestId('create-name') as HTMLInputElement;

    await typeBrainName('Fresh Name');
    await waitFor(() => {
      expect(nameInput.getAttribute('aria-invalid')).toBe('false');
    });
    const captionId = screen.getByTestId('create-target-caption').id;
    expect(captionId).not.toBe('');
    expect(nameInput.getAttribute('aria-describedby')).toBe(captionId);

    await typeBrainName(TAKEN);
    await waitFor(() => {
      expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    });
    const takenError = screen.getByTestId('create-name-error-taken');
    expect(takenError.getAttribute('role')).toBe('alert');
    const describedBy = (nameInput.getAttribute('aria-describedby') ?? '').split(' ');
    expect(describedBy).toContain(captionId);
    expect(describedBy).toContain(takenError.id);

    await typeBrainName('....');
    await waitFor(() => {
      expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    });
    expect(screen.getByTestId('create-name-error-erased').getAttribute('role')).toBe('alert');
  });

  test('a diverging name shows the non-blocking "Will be saved as" hint and keeps Create enabled', async () => {
    await renderDialog();
    await waitForLocationHydrate();

    await typeBrainName('Plant/Care');

    await waitFor(
      () => {
        const hint = screen.queryByTestId('create-name-hint-diverged');
        expect(hint).not.toBeNull();
        expect(hint?.textContent).toContain('Plant-Care');
      },
      { timeout: 2000 },
    );
    expect(screen.getByTestId('create-target-caption').textContent).toContain(
      `${PARENT}/Plant-Care`,
    );
    await waitForSubmitEnabled();

    const divergedHint = screen.getByTestId('create-name-hint-diverged');
    expect(divergedHint.getAttribute('role')).toBe('status');
    const divergedNameInput = screen.getByTestId('create-name') as HTMLInputElement;
    expect(divergedNameInput.getAttribute('aria-invalid')).toBe('false');
    const divergedDescribedBy = (divergedNameInput.getAttribute('aria-describedby') ?? '').split(
      ' ',
    );
    expect(divergedDescribedBy).toContain(divergedHint.id);
    expect(divergedDescribedBy).toContain(screen.getByTestId('create-target-caption').id);

    await typeBrainName('');
    await waitFor(
      () => {
        expect(screen.queryByTestId('create-name-hint-diverged')).toBeNull();
      },
      { timeout: 2000 },
    );
  });

  test('Location shows actionable copy (not a stuck spinner) when defaultProjectsRoot rejects; Browse still works', async () => {
    const stub = makeBridge();
    stub.setDefaultProjectsRootImpl(() => Promise.reject(new Error('no default root')));
    await renderDialog(stub);

    await waitFor(
      () => {
        const display = screen.getByTestId('create-location-display').textContent ?? '';
        expect(display).not.toContain('Resolving default location');
        expect(display).toContain('No location selected');
      },
      { timeout: 2000 },
    );

    stub.setPickedParent(SECOND_PARENT);
    fireEvent.click(screen.getByTestId('create-browse'));
    await waitFor(
      () => {
        expect(screen.getByTestId('create-location-display').textContent).toContain(SECOND_PARENT);
      },
      { timeout: 2000 },
    );
  });

  test('a create that fails surfaces the inline error strip, keeps the dialog open, and re-enables Create', async () => {
    const stub = makeBridge();
    stub.setCreateImpl(() =>
      Promise.reject(
        new Error(`target-not-empty: Target folder is not empty: ${PARENT}/${BRAIN_NAME}`),
      ),
    );
    const { onOpenChange } = await renderDialog(stub);
    await waitForLocationHydrate();

    await typeBrainName(BRAIN_NAME);
    await waitForSubmitEnabled();
    fireEvent.click(screen.getByTestId('create-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('create-submit-error')).not.toBeNull();
    });
    expect(screen.getByTestId('create-submit-error').getAttribute('role')).toBe('alert');
    expect(stub.createCalls).toHaveLength(1);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    await waitFor(() => {
      expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(false);
    });
  });

  test('a create whose new brain the opener refused shows the message the refusal carries', async () => {
    const message = 'OpenKnowledge cannot read the database recorded for /Users/me/notes.';
    const stub = makeBridge();
    stub.setCreateImpl(() => Promise.reject(new CreateBrainError({ kind: 'not-opened', message })));
    await renderDialog(stub);
    await waitForLocationHydrate();

    await typeBrainName(BRAIN_NAME);
    await waitForSubmitEnabled();
    fireEvent.click(screen.getByTestId('create-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('create-submit-error').textContent).toBe(message);
    });
  });

  test('while the create is in flight the busy guard blocks dialog dismissal until it settles', async () => {
    const stub = makeBridge();
    let releaseCreate: () => void = () => {};
    stub.setCreateImpl(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      releaseCreate = resolve;
      return promise;
    });
    const { onOpenChange } = await renderDialog(stub);
    await waitForLocationHydrate();

    await typeBrainName(BRAIN_NAME);
    await waitForSubmitEnabled();
    fireEvent.click(screen.getByTestId('create-submit'));

    await waitFor(() => {
      expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    releaseCreate();
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });
});
