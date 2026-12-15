import type {
  AccountKey,
  BrainKey,
  CloudBrainId,
  CloudServer,
  DeviceBrainId,
  LoneFileDigest,
  PlaceKey,
} from './index.ts';

declare const deviceBrainId: DeviceBrainId;
declare const cloudBrainId: CloudBrainId;
declare const brainKeyValue: BrainKey;
declare const accountKeyValue: AccountKey;
declare const placeKeyValue: PlaceKey;

// @ts-expect-error -- a device brain's id is not a Cloud brain's id; without the brand it could be sent to a Cloud server as if it named a brain there.
const _deviceAsCloud: CloudBrainId = deviceBrainId;
void _deviceAsCloud;

// @ts-expect-error -- a Cloud brain's id is not a device brain's id; without the brand it could be keyed as a brain on this computer.
const _cloudAsDevice: DeviceBrainId = cloudBrainId;
void _cloudAsDevice;

// @ts-expect-error -- a server address goes through parseCloudServer, which reduces it to its origin; an unparsed address with a path could key one server two ways.
const _rawServer: CloudServer = 'https://example.com/';
void _rawServer;

// @ts-expect-error -- a lone file's digest is made only by loneFileDigest from the file's path; other text would name storage no lone file maps to.
const _rawDigest: LoneFileDigest = 'plain';
void _rawDigest;

// @ts-expect-error -- an account's key is not a brain's key; mixing them would file a value kept for an account under a brain.
const _accountAsBrain: BrainKey = accountKeyValue;
void _accountAsBrain;

// @ts-expect-error -- a brain's key is not a place's key; mixing them would file a value kept for a brain under a place.
const _brainAsPlace: PlaceKey = brainKeyValue;
void _brainAsPlace;

// @ts-expect-error -- a place's key is not an account's key; mixing them would file a value kept for a place under an account.
const _placeAsAccount: AccountKey = placeKeyValue;
void _placeAsAccount;
