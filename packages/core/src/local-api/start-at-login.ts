import { z } from 'zod';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { closedResponseEnum, responseEnum } from '../public-api/response-enum.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_START_AT_LOGIN_PATH = '/v1/local/device/start-at-login';

export const START_AT_LOGIN_CHOICES = ['off', 'background', 'app'] as const;

export type StartAtLoginChoice = (typeof START_AT_LOGIN_CHOICES)[number];

export const START_AT_LOGIN_SYSTEM_STATES = [
  'registered',
  'not_registered',
  'needs_approval',
  'unknown',
] as const;

export type StartAtLoginSystem = (typeof START_AT_LOGIN_SYSTEM_STATES)[number];

export const StartAtLoginChoiceSchema = z.enum(START_AT_LOGIN_CHOICES).meta({
  description:
    "What starts at login: `off` nothing; `background` the menu bar or tray icon with no window, keeping folders syncing and agents served, or the app's window without a tray; `app` the app. `background` needs `background.showIcon` on.",
});

export const StartAtLoginSchema = z
  .object({
    chosen: closedResponseEnum(StartAtLoginChoiceSchema, {
      description:
        'The value last asked for and kept. A change the system holds for approval keeps it.',
    }),
    system: responseEnum(START_AT_LOGIN_SYSTEM_STATES, {
      description:
        'The system’s login registration for the app, read now: `registered`, `not_registered` (including when turned off in the system’s settings on Windows or Linux), `needs_approval` (macOS awaits approval in System Settings) or `unknown`. Treat an unrecognized status as `unknown`.',
    }),
  })
  .meta({
    id: 'LocalStartAtLogin',
    description:
      'Start at login on this computer: the value asked for and what the system reports.',
  });

export type StartAtLogin = z.infer<typeof StartAtLoginSchema>;

export const StartAtLoginChangeSchema = z
  .object({ chosen: StartAtLoginChoiceSchema })
  .meta({ id: 'LocalStartAtLoginChange' });

export const getLocalStartAtLogin = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_START_AT_LOGIN_PATH,
    operationId: 'local_device_startAtLogin_get',
    summary: 'Read Start at login on this computer',
    description:
      'Returns the value last asked for and asks the operating system what it has registered. The operation is served only where the app can register itself at login.',
    tags: ['Device'],
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'read' },
)
  .errors({ NOT_FOUND: {} })
  .output(StartAtLoginSchema);

export const updateLocalStartAtLogin = procedure(
  {
    method: 'PUT',
    path: LOCAL_DEVICE_START_AT_LOGIN_PATH,
    operationId: 'local_device_startAtLogin_replace',
    summary: 'Change Start at login on this computer',
    description:
      'Asks the operating system to register what `chosen` starts at login, or to remove it for `off`, and answers with what the system then reports. A change macOS holds for approval keeps `chosen` with `system` `needs_approval`. A refusal (`START_AT_LOGIN_ICON_OFF` or `START_AT_LOGIN_SYSTEM_REFUSED`) changes nothing. When the outcome is unknown it answers `WRITE_OUTCOME_UNKNOWN` and keeps the earlier `chosen`. Changes apply in arrival order, and turning the icon off while `background` is chosen sets `off`. A change sends the `settings` event.',
    tags: ['Device'],
  },
  { permission: localEndpoint(), stability: 'stable', effect: 'update', idempotent: true },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    NOT_FOUND: {},
    ...causes('START_AT_LOGIN_ICON_OFF', 'START_AT_LOGIN_SYSTEM_REFUSED', 'WRITE_OUTCOME_UNKNOWN'),
  })
  .input(StartAtLoginChangeSchema)
  .output(StartAtLoginSchema);
