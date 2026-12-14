import {
  buildMipmapChainSync,
  type MipmapWorkerRequest,
  type MipmapWorkerResponse,
} from './mipmap-generator.ts';
import type { BitmapLike } from './types.ts';

function isDedicatedWorkerScope(): boolean {
  if (typeof document !== 'undefined') return false;
  if (typeof self === 'undefined') return false;
  const g = self as unknown as {
    postMessage?: unknown;
    importScripts?: unknown;
    DedicatedWorkerGlobalScope?: unknown;
  };
  return (
    typeof g.postMessage === 'function' &&
    (typeof g.DedicatedWorkerGlobalScope === 'function' || typeof g.importScripts === 'function')
  );
}

function collectTransferables(items: readonly BitmapLike[]): Transferable[] {
  const transfer: Transferable[] = [];
  for (const item of items) {
    if (typeof ImageBitmap !== 'undefined' && item instanceof ImageBitmap) {
      transfer.push(item);
      continue;
    }
    const raw = item as unknown as { data?: Uint8Array };
    if (raw.data instanceof Uint8Array) {
      transfer.push(raw.data.buffer);
    }
  }
  return transfer;
}

if (isDedicatedWorkerScope()) {
  self.addEventListener('message', async (ev: MessageEvent<MipmapWorkerRequest>) => {
    const req = ev.data;
    if (!req || typeof req.id !== 'number') return;
    try {
      const source = req.blob ?? req.bitmap ?? req.rgba;
      if (!source) {
        throw new Error('Missing image payload for mipmap generation');
      }
      const result = await buildMipmapChainSync(source, req.options);
      const sendBitmap = req.bitmap ? undefined : result.bitmap;
      const transfer = collectTransferables(
        sendBitmap ? [sendBitmap, ...result.mipmaps] : result.mipmaps,
      );
      const response: MipmapWorkerResponse = {
        id: req.id,
        ok: true,
        bitmap: sendBitmap,
        mipmaps: result.mipmaps,
      };
      (self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }).postMessage(
        response,
        transfer,
      );
      if (req.bitmap) {
        req.bitmap.close?.();
      }
    } catch (err) {
      req.bitmap?.close?.();
      const response: MipmapWorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      (self as unknown as { postMessage(msg: unknown): void }).postMessage(response);
    }
  });
}
