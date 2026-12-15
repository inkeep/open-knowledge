import { DESKTOP_PRODUCTS, type DesktopProductName } from './product.ts';

function identity<const Name extends DesktopProductName>(name: Name) {
  return {
    commandName: DESKTOP_PRODUCTS[name].cliCommandName,
    stateDirectory: DESKTOP_PRODUCTS[name].userHomeDirName,
  };
}

export const CLI_IDENTITIES = {
  stable: identity('stable'),
  beta: identity('beta'),
  cloud: identity('cloud'),
} as const;

export type CliIdentity = (typeof CLI_IDENTITIES)[keyof typeof CLI_IDENTITIES];
