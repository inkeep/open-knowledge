import { useLayoutEffect, useRef } from 'react';
import { requestArrivalFocus } from './brain-switch';
import { BackgroundProcessUnavailablePage } from './desktop-window/BackgroundProcessUnavailablePage';
import { useBackgroundProcessNeedsYou } from './desktop-window/background-process-message';
import { focusLeftOnShellPage } from './ShellPage';
import { ThisMacHome } from './ThisMacHome';
import type { ThisMacHomeInputs } from './this-mac-home-inputs';
import { useThisComputerBrains } from './use-this-computer-brains';

export type ThisMacHomeScreenInputs = Omit<ThisMacHomeInputs, 'brains'>;

export function ThisMacHomeScreen(inputs: ThisMacHomeScreenInputs) {
  const { brains } = useThisComputerBrains();
  const needsYou = useBackgroundProcessNeedsYou();
  const showedRecoveryPage = useRef(false);
  const { homePath } = inputs;

  useLayoutEffect(() => {
    const changedPage = showedRecoveryPage.current !== needsYou;
    showedRecoveryPage.current = needsYou;
    if (changedPage && focusLeftOnShellPage()) requestArrivalFocus(homePath);
  }, [homePath, needsYou]);

  if (needsYou) return <BackgroundProcessUnavailablePage arrivalPath={homePath} />;
  return <ThisMacHome {...inputs} brains={brains} />;
}
