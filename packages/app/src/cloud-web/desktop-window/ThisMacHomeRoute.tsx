import { useRouter, useRouterState } from '@tanstack/react-router';
import { ASK_HASH } from '@/lib/home-ask';
import { NEW_DOC_HASH } from '@/lib/new-doc-intent';
import { openLocalBrainInNewWindow } from '../new-window-gesture';
import { useSignedInAccount } from '../shell-data';
import { ThisMacHomeScreen } from '../ThisMacHomeScreen';
import { THIS_COMPUTER_HOME_PATH } from '../this-computer-paths';
import { openFileInItsWindow, revealLocalBrainFolder } from './local-brain-actions';
import {
  goToDeleteLocalBrain,
  goToLocalBrainSettings,
  switchToLocalBrain,
} from './local-brain-navigation';
import { openNewBrainDialog } from './NewBrainDialogHost';
import { openFolderDialog } from './OpenFolderDialogHost';
import { useAccountSignInAction } from './sign-in-action';
import { windowBridge } from './window-bridge';

export function ThisMacHomeRoute() {
  const router = useRouter();
  const signIn = useAccountSignInAction();
  const account = useSignedInAccount().data;
  const bridge = windowBridge();
  const arrival = useRouterState({
    select: (state) => state.location.state.thisMacArrival ?? null,
  });
  return (
    <ThisMacHomeScreen
      arrival={arrival}
      dismissArrival={() =>
        void router.navigate({
          to: '/this-device/',
          replace: true,
          state: (previous) => ({ ...previous, thisMacArrival: undefined }),
        })
      }
      openBrain={(brainId) => void switchToLocalBrain(router, { brainId, focus: 'heading' })}
      openBrainSettings={(brainId) => void goToLocalBrainSettings(router, brainId)}
      deleteMissingBrain={(brainId) => void goToDeleteLocalBrain(router, brainId)}
      revealBrainFolder={revealLocalBrainFolder}
      openInNewWindow={openLocalBrainInNewWindow}
      homeDirectory={bridge.config.homeDirectory ?? null}
      platform={bridge.platform}
      personName={account === undefined || account.name === '' ? null : account.name}
      homePath={THIS_COMPUTER_HOME_PATH}
      newFileIn={(brainId) =>
        void switchToLocalBrain(router, { brainId, focus: 'heading', hash: NEW_DOC_HASH })
      }
      askIn={(brainId) =>
        void switchToLocalBrain(router, { brainId, focus: 'stay', hash: ASK_HASH })
      }
      newBrain={openNewBrainDialog}
      openFolder={openFolderDialog}
      openFile={openFileInItsWindow}
      signIn={bridge.config.cloudServer !== null && account === undefined ? signIn : undefined}
    />
  );
}
