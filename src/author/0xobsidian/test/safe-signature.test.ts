/**
 * The 0xobsidian author proof is the author Safe's, not the owner EOA's.
 *
 * `signMessage` and `asSafeSigner()` are exercised offline: the threshold read
 * and the `isValidSignature` answer are injected, so no RPC is touched. The
 * mock Safe read recovers the packed owner signature off the SafeMessage hash,
 * which is what a real fallback handler does before answering the magic value.
 */

import { describe, it, expect, vi } from 'vitest';
import { hashMessage, recoverAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SAFE_1271_MAGIC, safeMessageHash, verifySafeSignature } from '@s2s/soul2soul-shared';

import { PermissionlessSafeService } from '../src/eth/permissionless.safe.service.js';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const SAFE = '0x3333333333333333333333333333333333333333' as Address;
const CHAIN_ID = 8453;

function stripSafeV(signature: string): Hex {
	const hex = signature.replace(/^0x/, '');
	const v = Number.parseInt(hex.slice(-2), 16);
	return `0x${hex.slice(0, -2)}${(v - 4).toString(16).padStart(2, '0')}` as Hex;
}

function makeService(threshold: bigint) {
	const main = {
		plugin: { settings: { rpc_key: 'dummy', pimlico_key: 'dummy' } },
	};
	const svc = new PermissionlessSafeService(main as any, 'BASE');
	const account = privateKeyToAccount(KEY);
	svc.signer = account;
	svc.address = SAFE;
	svc.chainId = CHAIN_ID;
	svc.publicClient = {
		readContract: vi.fn(async (args: any) => {
			expect(args.functionName).toBe('getThreshold');
			expect(args.address).toBe(SAFE);
			return threshold;
		}),
	};
	return { svc, account };
}

/** A Safe read that answers the magic value only for a valid owner signature. */
function mockSafeRead(account: Address) {
	return vi.fn(async (_target: string, _abi: string[], fn: string, args: unknown[]) => {
		expect(fn).toBe('isValidSignature');
		const [digest, signature] = args as [string, string];
		const hash = safeMessageHash({ chainId: CHAIN_ID, safe: SAFE, digest });
		const owner = await recoverAddress({
			hash: hashMessage({ raw: hash as Hex }),
			signature: stripSafeV(signature),
		});
		return owner.toLowerCase() === account.toLowerCase() ? SAFE_1271_MAGIC : '0xffffffff';
	});
}

describe('PermissionlessSafeService.signMessage', () => {
	it('signs as the Safe and its auth message verifies through isValidSignature', async () => {
		const { svc, account } = makeService(1n);
		const signature = await svc.signMessage('lit actions auth');
		const digest = hashMessage('lit actions auth');

		expect(signature).toHaveLength(2 + 130);

		const read = mockSafeRead(account.address);
		await expect(
			verifySafeSignature({ read, chainId: CHAIN_ID, safe: SAFE, digest, signature }),
		).resolves.toBe(true);

		// The verifier asked the Safe about exactly the message the plugin signed.
		expect(read).toHaveBeenCalledWith(SAFE, expect.any(Array), 'isValidSignature', [
			digest,
			signature,
		]);
	});

	it('refuses a threshold-2 Safe, naming the threshold', async () => {
		const { svc } = makeService(2n);
		await expect(svc.signMessage('lit actions auth')).rejects.toThrow('requires 2 signatures');
	});
});

describe('PermissionlessSafeService.asSafeSigner', () => {
	it('names the Safe and signs any digest without re-hashing it', async () => {
		const { svc, account } = makeService(1n);
		const digest = `0x${'ab'.repeat(32)}` as Hex;
		const safeSigner = svc.asSafeSigner();

		expect(safeSigner.safe).toBe(SAFE);
		const signature = await safeSigner.sign(digest);

		const read = mockSafeRead(account.address);
		await expect(
			verifySafeSignature({ read, chainId: CHAIN_ID, safe: SAFE, digest, signature }),
		).resolves.toBe(true);
		expect(read.mock.calls[0][3]).toEqual([digest, signature]);
	});
});
