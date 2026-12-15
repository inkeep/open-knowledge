import { Blob as NodeBlob } from 'node:buffer';

export function adoptNodeRealmByteArrays(): void {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype)
    .constructor as Uint8ArrayConstructor;
  globalThis.Blob = NodeBlob as typeof Blob;
}
