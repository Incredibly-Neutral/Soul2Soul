// src/lib/signer-popup.ts

/** How long the signing popup gets to answer before the attempt is failed. */
const POPUP_TIMEOUT_MS = 180_000;

/** How often a popup that has not answered is checked for being closed. */
const POPUP_CLOSED_POLL_MS = 500;

/** The single window name, so repeated clicks reuse one popup instead of stacking. */
const POPUP_NAME = 's2s-author-signer';

/**
 * Sign `message` in a same-origin popup running `sign.html`.
 *
 * A wallet that injects only the top frame (Freedom) is unreachable from the
 * Safe iframe: `window.ethereum` and EIP-6963 are both empty there. Opening a
 * page on the app's own origin gives the wallet a top frame to inject into.
 * The popup signs and posts the signature back; this page never builds a
 * provider over a wallet it cannot see.
 */
export function signInPopup(message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const win = globalThis.window;
    const base = globalThis.document?.baseURI ?? globalThis.location?.href;
    const url = new URL('sign.html', base);
    url.searchParams.set('message', message);

    const popup = win?.open(url.toString(), POPUP_NAME, 'popup,width=460,height=620') ?? null;
    if (popup === null) {
      reject(
        new Error(
          'The signing popup was blocked. Allow popups for this site so the signing window can open.',
        ),
      );
      return;
    }
    popup.focus();

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closedPoll: ReturnType<typeof setInterval> | undefined;

    function cleanup() {
      win?.removeEventListener('message', onMessage as EventListener);
      clearTimeout(timer);
      clearInterval(closedPoll);
    }

    function finish(action: () => void) {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    }

    function onMessage(event: MessageEvent) {
      if (event.origin !== globalThis.location?.origin) return;
      if (event.source !== popup) return;

      const data = event.data as
        | { type?: unknown; ok?: unknown; signature?: unknown; error?: unknown }
        | null;
      if (data?.type !== 's2s-signer') return;

      if (data.ok) {
        // A success without a usable signature is a malformed answer, not an
        // empty signature to hand to ethers.
        if (typeof data.signature !== 'string' || data.signature.length === 0) {
          finish(() => reject(new Error('The signing window returned no signature.')));
          return;
        }
        const signature = data.signature;
        finish(() => resolve(signature));
      } else {
        finish(() =>
          reject(new Error(typeof data.error === 'string' ? data.error : 'Signing failed.')),
        );
      }
    }

    timer = setTimeout(() => {
      finish(() =>
        reject(new Error('The signing window did not answer within 180 seconds.')),
      );
    }, POPUP_TIMEOUT_MS);

    closedPoll = setInterval(() => {
      if (popup.closed) {
        finish(() =>
          reject(new Error('The signing window was closed before a signature was returned.')),
        );
      }
    }, POPUP_CLOSED_POLL_MS);

    win?.addEventListener('message', onMessage as EventListener);
  });
}
