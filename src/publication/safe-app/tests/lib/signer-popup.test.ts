import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { signInPopup } from '../../src/lib/signer-popup';

const ORIGIN = 'https://app.example';

interface FakePopup {
  closed: boolean;
  focus: ReturnType<typeof vi.fn>;
}

let target: EventTarget;
let popup: FakePopup;
let open: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  target = new EventTarget();
  popup = { closed: false, focus: vi.fn() };
  open = vi.fn(() => popup);

  (globalThis as any).window = {
    open,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };
  (globalThis as any).location = { origin: ORIGIN };
  (globalThis as any).document = { baseURI: `${ORIGIN}/safe-app/` };
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).window;
  delete (globalThis as any).location;
  delete (globalThis as any).document;
});

function deliver(
  data: unknown,
  options: { origin?: string; source?: unknown } = {},
) {
  // Node's MessageEvent insists `source` is a MessagePort; a fake popup is not
  // one. Define the property on the instance instead (the browser accepts a
  // WindowProxy here, which is what the code compares against).
  const event = new MessageEvent('message', { data, origin: options.origin ?? ORIGIN });
  Object.defineProperty(event, 'source', {
    value: options.source ?? popup,
    configurable: true,
  });
  target.dispatchEvent(event);
}

describe('signInPopup', () => {
  it('opens sign.html on the document origin with the encoded message', () => {
    const pending = signInPopup('hello world');
    expect(open).toHaveBeenCalledTimes(1);
    const [url, name, features] = open.mock.calls[0] as [string, string, string];
    expect(url.startsWith(`${ORIGIN}/safe-app/sign.html?`)).toBe(true);
    expect(new URL(url).searchParams.get('message')).toBe('hello world');
    expect(name).toBe('s2s-author-signer');
    expect(features).toContain('popup');
    expect(popup.focus).toHaveBeenCalledTimes(1);
    // Settle the pending promise so no timer outlives the test.
    deliver({ type: 's2s-signer', ok: true, signature: '0xsig' });
    return expect(pending).resolves.toBe('0xsig');
  });

  it('ignores a message from the wrong origin or the wrong source, then resolves the correct one', async () => {
    const pending = signInPopup('hello');

    deliver({ type: 's2s-signer', ok: true, signature: 'evil' }, { origin: 'https://evil.example' });
    deliver({ type: 's2s-signer', ok: true, signature: 'wrong-source' }, { source: {} });
    await vi.advanceTimersByTimeAsync(0);

    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    deliver({ type: 's2s-signer', ok: true, signature: '0xreal' });
    await expect(pending).resolves.toBe('0xreal');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an ok:true answer without a usable signature', async () => {
    const nonString = signInPopup('hello');
    deliver({ type: 's2s-signer', ok: true, signature: 42 });
    await expect(nonString).rejects.toThrow(/no signature/);

    const empty = signInPopup('hello');
    deliver({ type: 's2s-signer', ok: true, signature: '' });
    await expect(empty).rejects.toThrow(/no signature/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with the error carried by an ok:false message', async () => {
    const pending = signInPopup('hello');
    deliver({ type: 's2s-signer', ok: false, error: 'user rejected the request' });
    await expect(pending).rejects.toThrow('user rejected the request');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects when the popup closes before an answer', async () => {
    const pending = signInPopup('hello');
    // Mark the rejection handled before the timer fires; the assertion follows.
    pending.catch(() => {});
    popup.closed = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).rejects.toThrow(/closed before a signature/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects when the popup is blocked', async () => {
    open.mockReturnValueOnce(null);
    await expect(signInPopup('hello')).rejects.toThrow(/popups/i);
  });

  it('rejects after 180 seconds without an answer', async () => {
    const pending = signInPopup('hello');
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(180_000);
    await expect(pending).rejects.toThrow(/180 seconds/);
    expect(vi.getTimerCount()).toBe(0);
  });
});
