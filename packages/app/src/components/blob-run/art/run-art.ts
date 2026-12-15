import type { ReactNode } from 'react';
import type { RunTheme } from '../season/run-theme';
import { christmas } from './themes/christmas';
import { fall } from './themes/fall';
import { halloween } from './themes/halloween';
import { spring } from './themes/spring';
import { summer } from './themes/summer';
import { winter } from './themes/winter';

export interface RunArt {
  readonly ground: readonly [ReactNode, ReactNode];
  readonly flyer: readonly [ReactNode, ReactNode];
  readonly hanging: ReactNode;
  readonly backdrop: ReactNode;
}

const ART = { spring, summer, fall, winter, halloween, christmas } as const;

export function artFor({ season, holiday }: RunTheme): RunArt {
  return ART[holiday ?? season];
}
