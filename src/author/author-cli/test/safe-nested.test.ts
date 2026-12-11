// ============================================================================
// The nested userOp signature, pinned.
//
// These vectors are literals, not recomputed from the implementation: a key,
// a SafeOp hash and the author Safe produce one known 162-byte blob, and the
// EOA-owned case must stay on the plain 65-byte path.
// ============================================================================

import {
  concatHex,
  hashTypedData,
  keccak256,
  pad,
  recoverAddress,
  size,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import {
  nestedUserOpSignature,
  packContractSignature,
  safeOpMessageData,
  safeMessageHash,
  signSafeMessage,
  signingContractOwner,
} from '../src/adapters/safe-nested';
import { CliError } from '../src/lib/errors';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const account = privateKeyToAccount(KEY);
const AUTHOR_SAFE = '0x3333333333333333333333333333333333333333' as const;
const EOA = '0x1111111111111111111111111111111111111111' as const;
const CHAIN_ID = 8453;
const SAFE_OP_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;

const MODULE = '0x2222222222222222222222222222222222222222' as const;
const SAFE_OP = {
  domain: { chainId: CHAIN_ID, verifyingContract: MODULE },
  types: {
    SafeOp: [
      { type: 'address', name: 'safe' },
      { type: 'uint256', name: 'nonce' },
      { type: 'bytes', name: 'initCode' },
      { type: 'bytes', name: 'callData' },
      { type: 'uint128', name: 'verificationGasLimit' },
      { type: 'uint128', name: 'callGasLimit' },
      { type: 'uint256', name: 'preVerificationGas' },
      { type: 'uint128', name: 'maxPriorityFeePerGas' },
      { type: 'uint128', name: 'maxFeePerGas' },
      { type: 'bytes', name: 'paymasterAndData' },
      { type: 'uint48', name: 'validAfter' },
      { type: 'uint48', name: 'validUntil' },
      { type: 'address', name: 'entryPoint' },
    ],
  } as const,
  primaryType: 'SafeOp' as const,
  message: {
    safe: AUTHOR_SAFE,
    nonce: 1n,
    initCode: '0x',
    callData: '0x1234',
    verificationGasLimit: 1n,
    callGasLimit: 1n,
    preVerificationGas: 1n,
    maxPriorityFeePerGas: 1n,
    maxFeePerGas: 1n,
    paymasterAndData: '0x',
    validAfter: 0,
    validUntil: 0,
    entryPoint: '0x5555555555555555555555555555555555555555',
  },
} as const;

/** Pinned with the key above; recomputing it would only agree with itself. */
const INNER_SIGNATURE =
  '0x8e8079afe8bea087ad433f018bf206e8b7c138f288dfe50a76f13fd91ef0ed0f294874e6a55ac9a3e8771e1b7bcd89b43a2104d4b101fd718f9bd90c6b8710011c' as const;

const PACKED =
  '0x000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000000000000410000000000000000000000000000000000000000000000000000000000000000418e8079afe8bea087ad433f018bf206e8b7c138f288dfe50a76f13fd91ef0ed0f294874e6a55ac9a3e8771e1b7bcd89b43a2104d4b101fd718f9bd90c6b8710011c' as const;

describe('safeMessageHash', () => {
  it('is the SafeMessage the author Safe handler validates', () => {
    expect(safeMessageHash({ chainId: CHAIN_ID, safe: AUTHOR_SAFE, message: SAFE_OP_HASH })).toBe(
      '0xb7eea333095df723ef78b44c00c7022e39ad0eb80ed7b1ba4d1b63d3fffff108',
    );
  });
});

describe('signSafeMessage', () => {
  it('recovers to the EOA that owns the author Safe', async () => {
    const signature = await signSafeMessage(
      { chainId: CHAIN_ID, safe: AUTHOR_SAFE, message: SAFE_OP_HASH },
      KEY,
    );
    expect(signature).toBe(INNER_SIGNATURE);
    expect(
      await recoverAddress({
        hash: safeMessageHash({ chainId: CHAIN_ID, safe: AUTHOR_SAFE, message: SAFE_OP_HASH }),
        signature,
      }),
    ).toBe(account.address);
  });
});

describe('packContractSignature', () => {
  it('writes the fixed 162-byte layout for one contract signature', () => {
    expect(packContractSignature(AUTHOR_SAFE, INNER_SIGNATURE)).toBe(PACKED);
    expect(size(PACKED)).toBe(162);
  });

  it('starts with the padded verifier, the offset 65 and type 0', () => {
    const verifier = `0x${PACKED.slice(2, 66)}` as Hex;
    const offset = BigInt(`0x${PACKED.slice(66, 130)}`);
    const type = Number(BigInt(`0x${PACKED.slice(130, 132)}`));
    const length = BigInt(`0x${PACKED.slice(132, 196)}`);

    expect(verifier).toBe(pad(AUTHOR_SAFE, { size: 32 }));
    expect(offset).toBe(65n);
    expect(type).toBe(0);
    expect(length).toBe(65n);
    expect(`0x${PACKED.slice(196)}`).toBe(INNER_SIGNATURE);
  });

  it('refuses a payload that is not one ECDSA signature', () => {
    expect(() => packContractSignature(AUTHOR_SAFE, '0x1234')).toThrow(/65-byte/);
  });
});

describe('nestedUserOpSignature', () => {
  it('signs the EIP-712 pre-image of the SafeOp, not the hash', () => {
    expect(keccak256(safeOpMessageData(SAFE_OP))).toBe(hashTypedData(SAFE_OP));
  });

  it('packs the EOA signature of the author Safe message', async () => {
    expect(
      await nestedUserOpSignature({
        chainId: CHAIN_ID,
        authorSafe: AUTHOR_SAFE,
        safeOp: SAFE_OP,
        privateKey: KEY,
      }),
    ).toBe(
      '0x00000000000000000000000033333333333333333333333333333333333333330000000000000000000000000000000000000000000000000000000000000041000000000000000000000000000000000000000000000000000000000000000041c27517bcdc91bfdabc6803d56c380ac63c2b17bfa89e2770bdcc124e44a8599a0264ee1aa24798a8053b80176c94bf5edcb9dc4bbfaad8b3511b70a86c37697b1c',
    );
  });

  it('signs the SafeOp hash when the outer Safe is 1.5.0', async () => {
    // Safe 1.5.0 hands `isValidSignature` the hash, not the pre-image, so the
    // author Safe wraps the hash in its SafeMessage. Pinned with the key above.
    expect(hashTypedData(SAFE_OP)).toBe(
      '0xd32187f6778aadeb28867caa8378fa51e09121499ed7351b7aa4daecb645b91a',
    );
    expect(
      await nestedUserOpSignature({
        chainId: CHAIN_ID,
        authorSafe: AUTHOR_SAFE,
        safeOp: SAFE_OP,
        privateKey: KEY,
        outerSafeVersion: '1.5.0',
      }),
    ).toBe(
      '0x000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000000000000410000000000000000000000000000000000000000000000000000000000000000415e4453e0123258111813648ade21345a032c1659b76fc2c27c671db730907d9e6a881e1f02964ea897367ed9877e19c61e8edc4aa6d4ef392200ac995a4828f11c',
    );
  });
});

describe('signingContractOwner', () => {
  const OTHER_SAFE = '0x4444444444444444444444444444444444444444' as const;

  it('keeps the EOA path when the signing EOA is an owner beside one contract', async () => {
    expect(
      await signingContractOwner({
        safe: AUTHOR_SAFE,
        signer: EOA,
        owners: [EOA, AUTHOR_SAFE],
        hasCode: () => Promise.resolve(true),
        owns: () => Promise.resolve(true),
      }),
    ).toBeUndefined();
  });

  it('signs as the one contract owner when the EOA is absent', async () => {
    expect(
      await signingContractOwner({
        safe: AUTHOR_SAFE,
        signer: EOA,
        owners: [AUTHOR_SAFE],
        hasCode: () => Promise.resolve(true),
        owns: () => Promise.resolve(true),
      }),
    ).toBe(AUTHOR_SAFE);
  });

  it('picks the contract owner that lists the EOA when several contracts own the Safe', async () => {
    expect(
      await signingContractOwner({
        safe: AUTHOR_SAFE,
        signer: EOA,
        owners: [OTHER_SAFE, AUTHOR_SAFE],
        hasCode: () => Promise.resolve(true),
        owns: (contract) => Promise.resolve(contract === AUTHOR_SAFE),
      }),
    ).toBe(AUTHOR_SAFE);
  });

  it('refuses two contract owners that both list the EOA with owner_ambiguous', async () => {
    const failure = await signingContractOwner({
      safe: AUTHOR_SAFE,
      signer: EOA,
      owners: [OTHER_SAFE, AUTHOR_SAFE],
      hasCode: () => Promise.resolve(true),
      owns: () => Promise.resolve(true),
    })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('owner_ambiguous');
    expect((failure as CliError).message).toContain(AUTHOR_SAFE);
    expect((failure as CliError).message).toContain(OTHER_SAFE);
    expect((failure as CliError).message).toContain('publication Safe');
  });

  it('keeps the EOA path when no owner has code', async () => {
    const hasCode = (): Promise<boolean> => Promise.resolve(false);
    const owns = (): Promise<boolean> => Promise.resolve(false);
    expect(
      await signingContractOwner({ safe: AUTHOR_SAFE, signer: EOA, owners: [], hasCode, owns }),
    ).toBeUndefined();
    expect(
      await signingContractOwner({ safe: AUTHOR_SAFE, signer: EOA, owners: [EOA], hasCode, owns }),
    ).toBeUndefined();
  });
});

// The plain 65-byte signature is what permissionless already produces; this
// vector just keeps the two shapes distinguishable at the boundary.
it('a plain EOA signature is 65 bytes, not the nested 162', () => {
  const plain: Hex = concatHex([INNER_SIGNATURE]);
  expect(size(plain)).toBe(65);
  expect(size(PACKED)).toBe(162);
});

// Keep the imported types exercised so a narrowing change is visible here.
it('accepts the vector types', () => {
  const verifier: Address = AUTHOR_SAFE;
  expect(hashTypedData({ domain: { chainId: CHAIN_ID, verifyingContract: verifier }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message: SAFE_OP_HASH } })).toBe(safeMessageHash({ chainId: CHAIN_ID, safe: verifier, message: SAFE_OP_HASH }));
});
