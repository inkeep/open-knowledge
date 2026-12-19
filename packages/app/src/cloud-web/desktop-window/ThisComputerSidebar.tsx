import { useLingui } from '@lingui/react/macro';
import { Link, useRouteContext, useRouter } from '@tanstack/react-router';
import {
  SidebarContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
} from '@/components/ui/base-sidebar';
import { ShellSidebarRailSeparator } from '@/components/ui/shell-sidebar';
import { thisComputerLabel } from '@/lib/platform-labels';
import { isPlainActivation, openShellPage } from '../brain-switch';
import { openLocalBrainInNewWindow } from '../new-window-gesture';
import { ShellPlaceLinks } from '../ShellPlaceLinks';
import { ShellSettingsNav } from '../ShellSettingsNav';
import { SignedOutSwitcher } from '../SignedOutSwitcher';
import { firstDeviceSettingsPage } from '../settings-sections';
import type { ShellPlace } from '../shell-place-state';
import type { ThisComputerPlace } from '../ThisComputerGroup';
import { ThisMacBrainList } from '../ThisMacBrainList';
import { useAccountSettingsPages } from '../use-account-settings-pages';
import { revealLocalBrainFolder } from './local-brain-actions';
import {
  goToDeleteLocalBrain,
  goToLocalBrainSettings,
  goToThisComputerHome,
  switchToLocalBrain,
} from './local-brain-navigation';
import { openNewBrainDialog } from './NewBrainDialogHost';
import { useAccountSignInAction } from './sign-in-action';
import { windowBridge } from './window-bridge';

function onThisComputer(place: ShellPlace): boolean {
  return place.kind === 'this-computer-home' || place.kind === 'local-brain';
}

export function useThisComputerPlace(place: ShellPlace): ThisComputerPlace | undefined {
  const { t } = useLingui();
  const router = useRouter();
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  if (!desktopWindow) return undefined;
  return {
    label: thisComputerLabel(windowBridge().platform, t),
    current: onThisComputer(place),
    open: () => void goToThisComputerHome(router),
  };
}

export function ThisComputerBrainList({ place }: { place: ShellPlace }) {
  const router = useRouter();
  return (
    <ThisMacBrainList
      currentBrainId={place.kind === 'local-brain' ? place.brainId : null}
      openBrain={(brainId, arrival) =>
        void switchToLocalBrain(router, { brainId, focus: arrival?.focus ?? 'heading' })
      }
      newBrain={openNewBrainDialog}
      openBrainSettings={(brainId) => void goToLocalBrainSettings(router, brainId)}
      deleteMissingBrain={(brainId) => void goToDeleteLocalBrain(router, brainId)}
      revealBrainFolder={revealLocalBrainFolder}
      openInNewWindow={openLocalBrainInNewWindow}
      platform={windowBridge().platform}
    />
  );
}

export function thisComputerHomeLink(thisComputer: ThisComputerPlace) {
  return (
    <Link
      to="/this-device/"
      activeOptions={{ exact: true }}
      onClick={(event) => {
        if (!isPlainActivation(event)) return;
        event.preventDefault();
        thisComputer.open();
      }}
    />
  );
}

export function ThisComputerPlaceLinks({ thisComputer }: { thisComputer: ThisComputerPlace }) {
  const router = useRouter();
  const { t } = useLingui();
  const pages = useAccountSettingsPages();
  const settingsPage = firstDeviceSettingsPage(pages);
  return (
    <ShellPlaceLinks
      home={thisComputerHomeLink(thisComputer)}
      members={null}
      settings={
        settingsPage === undefined ? null : (
          <Link
            to={settingsPage.path}
            onClick={(event) => {
              if (!isPlainActivation(event)) return;
              event.preventDefault();
              void openShellPage(router, {
                name: t(settingsPage.label),
                arrivalPath: settingsPage.path,
                focus: 'heading',
                navigate: () => router.navigate({ to: settingsPage.path }),
              });
            }}
          />
        )
      }
    />
  );
}

export function SignedOutDesktopSidebar({
  place,
  thisComputer,
}: {
  place: ShellPlace;
  thisComputer: ThisComputerPlace;
}) {
  const signIn = useAccountSignInAction();
  if (place.kind === 'account-settings')
    return <ShellSettingsNav view="account" workspaceAlias={null} returnPath={null} />;
  return (
    <>
      {windowBridge().config.cloudServer === null ? null : (
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SignedOutSwitcher thisComputer={thisComputer} signIn={signIn} />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
      )}
      <SidebarContent className="scroll-fade-mask">
        <ShellSidebarRailSeparator />
        <ThisComputerPlaceLinks thisComputer={thisComputer} />
        <ThisComputerBrainList place={place} />
      </SidebarContent>
    </>
  );
}
