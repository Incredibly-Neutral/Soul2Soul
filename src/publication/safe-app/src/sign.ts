// src/sign.ts
//
// The same-origin signing page opened by `signer-popup.ts`. It exists because
// a wallet that injects only the top frame (Freedom) is invisible inside the
// Safe iframe, while a popup on the app's own origin is a top frame it can
// inject. The page signs the message and posts the answer to its opener.
import { ethers } from 'ethers';

const EIP6963_DISCOVERY_MS = 1500;

const statusEl = document.getElementById('status');
const signButton = document.getElementById('sign') as HTMLButtonElement | null;

const message = new URLSearchParams(location.search).get('message') || 'lit actions auth';

function setStatus(text: string) {
  if (statusEl) statusEl.textContent = text;
}

function hasInjectedProvider(): boolean {
  return typeof (window as { ethereum?: { request?: unknown } }).ethereum?.request === 'function';
}

/** The injected provider, or the first EIP-6963 announcement within 1.5 s. */
function findProvider(): Promise<unknown> {
  if (hasInjectedProvider()) {
    return Promise.resolve((window as { ethereum?: unknown }).ethereum);
  }

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;

    function settle(provider: unknown) {
      window.removeEventListener('eip6963:announceProvider', onAnnounce as EventListener);
      clearTimeout(timer);
      resolve(provider);
    }

    function onAnnounce(event: Event) {
      const provider = (event as CustomEvent<{ provider?: unknown }>).detail?.provider;
      if (provider !== null && provider !== undefined) settle(provider);
    }

    window.addEventListener('eip6963:announceProvider', onAnnounce as EventListener);
    timer = setTimeout(() => settle(null), EIP6963_DISCOVERY_MS);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  });
}

function postAnswer(answer: { ok: true; signature: string } | { ok: false; error: string }) {
  if (!window.opener) {
    setStatus('This page must be opened from the app.');
    return;
  }
  window.opener.postMessage({ type: 's2s-signer', ...answer }, location.origin);
}

async function sign() {
  if (!window.opener) {
    setStatus('This page must be opened from the app.');
    return;
  }

  if (signButton) signButton.disabled = true;
  setStatus('Waiting for your wallet...');

  const provider = await findProvider();
  if (provider === null || provider === undefined) {
    setStatus('No wallet found in this window.');
    if (signButton) signButton.disabled = false;
    return;
  }

  try {
    const signer = await new ethers.BrowserProvider(
      provider as ConstructorParameters<typeof ethers.BrowserProvider>[0],
    ).getSigner();
    const signature = await signer.signMessage(message);
    setStatus('Signed.');
    postAnswer({ ok: true, signature });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    setStatus(text);
    postAnswer({ ok: false, error: text });
  }
}

signButton?.addEventListener('click', () => {
  void sign();
});
