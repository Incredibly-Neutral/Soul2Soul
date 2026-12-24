import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  canAuthor,
  canAuthorVerdict,
  canPreview,
  canPublicationAuthor,
  canPublish,
  canRead,
  canReset,
  canReview,
  isOutOfForce,
  lastVersionBlock,
  type GateProof,
  type GateRead,
  type GateValueRead,
  type ProofVerifier,
} from './index';
import { DRAFTS_MODULE_INTERFACE_ID, OWNER_HISTORY_MODULE_INTERFACE_ID } from './modules';

// The gates are pure decision logic over injected reads and an injected proof
// verifier, so they can be tested without a chain or a key: record every
// question asked, answer from a table, and let the verifier decide.

const HEX32 = `0x${'11'.repeat(32)}`;
const DIGEST = `0x${'22'.repeat(32)}`;

const SAFE = '0x' + 'aa'.repeat(20);
const OTHER_SAFE = '0x' + 'bb'.repeat(20);
const PUBLICATION = '0x' + 'cc'.repeat(20);
const PUB_SAFE = '0x' + 'dd'.repeat(20);
const DRAFTS = '0x' + '11'.repeat(20);
const HISTORY = '0x' + '22'.repeat(20);
/** A second enabled module, for the two-modules-answer-one-role refusal. */
const EXTRA = '0x' + '33'.repeat(20);
const ZERO = '0x' + '0'.repeat(40);
/** The append block of the genesis's last version. */
const APPEND_BLOCK = 4321;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const proofFor = (signer: string, scheme: 'eoa' | 'erc1271' = 'erc1271'): GateProof => ({
  signer,
  signature: `0x${'ab'.repeat(65)}`,
  scheme,
  chainId: 8453,
});

/**
 * A verifier answer. `true`/`false` is constant; a function lets a test bind the
 * verifier to one identity, as a host's ERC-1271 verifier is bound to the Safe
 * in the proof it was given.
 */
const makeVerifier = (
  answer: boolean | ((proof: GateProof, digest: string) => boolean) = true,
): ProofVerifier =>
  vi.fn(async (proof: GateProof, digest: string) =>
    typeof answer === 'function' ? answer(proof, digest) : answer,
  );

interface ChainOptions {
  /** Whether the Safe answers a module list naming the drafts log and history. */
  modules?: boolean;
  /** Whether the Safe runs an owner-history module (off: drafts log only). */
  history?: boolean;
  /** An extra enabled module that also answers the drafts role id. */
  ambiguousDrafts?: boolean;
  /** `authorOf(genesis)` on the drafts module. */
  author?: string;
  /** `blocksOf(genesis)` on the drafts module. */
  blocks?: unknown;
  /** `canRead(genesis, who)` on the publication. */
  canRead?: boolean;
  /** `canPublish(author)` on the publication. */
  canPublish?: boolean;
  canReadThrows?: boolean;
}

/**
 * One author-side chain: the Safe's enabled modules answer the two role ids, the
 * drafts module answers `authorOf` and `blocksOf`, and the publication answers
 * `canRead`. Any ownership read is unexpected and throws, which is how a test
 * proves the gate never asks one.
 */
const makeChain = (options: ChainOptions = {}) => {
  const local: { target: string; fn: string; args: unknown[] }[] = [];
  const modules = options.modules ?? true;
  const history = options.history ?? true;

  const enabled = modules
    ? [DRAFTS, ...(history ? [HISTORY] : []), ...(options.ambiguousDrafts ? [EXTRA] : [])]
    : [];

  const read: GateRead = async (target, _abi, fn, args) => {
    local.push({ target, fn, args });
    if (fn === 'supportsInterface') {
      if (!modules) return false;
      if (args[0] === DRAFTS_MODULE_INTERFACE_ID) {
        return same(target, DRAFTS) || (options.ambiguousDrafts === true && same(target, EXTRA));
      }
      if (args[0] === OWNER_HISTORY_MODULE_INTERFACE_ID) return history && same(target, HISTORY);
      return false;
    }
    if (fn === 'canRead') {
      if (options.canReadThrows) throw new Error('rpc down');
      return options.canRead ?? true;
    }
    if (fn === 'canPublish') return options.canPublish ?? true;
    throw new Error(`unexpected boolean read ${fn}:${target}`);
  };

  const readValue: GateValueRead = async (target, _abi, fn, args) => {
    local.push({ target, fn, args });
    if (fn === 'getModulesPaginated') return [enabled, ZERO];
    if (fn === 'authorOf') return options.author ?? SAFE;
    if (fn === 'blocksOf') return options.blocks ?? [1, APPEND_BLOCK];
    throw new Error(`unexpected value read ${fn}:${target}`);
  };

  return { read, readValue, asked: local };
};

describe('lastVersionBlock', () => {
  it('takes the last entry of the list, whatever the decoder returned', () => {
    expect(lastVersionBlock([1, 2, 3])).toBe(3);
    expect(lastVersionBlock(['1', '2', '3'])).toBe(3);
    expect(lastVersionBlock([{ toNumber: () => 9 }])).toBe(9);
  });

  it('answers undefined when there is no block list to read', () => {
    expect(lastVersionBlock(undefined)).toBeUndefined();
    expect(lastVersionBlock([])).toBeUndefined();
    expect(lastVersionBlock('not-a-list')).toBeUndefined();
    expect(lastVersionBlock([{ nope: true }])).toBeUndefined();
  });
});

describe('canPublish', () => {
  it('admits an author Safe the publication whitelists, proved by that Safe', async () => {
    const { read, asked } = makeChain();
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(await canPublish(read, SAFE, PUBLICATION, proof, DIGEST, verify)).toBe(true);

    expect(asked.filter((a) => a.fn === 'canPublish')).toEqual([
      { target: PUBLICATION, fn: 'canPublish', args: [SAFE] },
    ]);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('refuses an author Safe the publication does not whitelist', async () => {
    const read: GateRead = async (_target, _abi, fn) => {
      if (fn === 'canPublish') return false;
      throw new Error(`unexpected read ${fn}`);
    };

    expect(
      await canPublish(read, SAFE, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
  });

  it('refuses a proof signed for another Safe without asking the verifier', async () => {
    const { read } = makeChain();
    const verify = makeVerifier(true);

    expect(
      await canPublish(read, SAFE, PUBLICATION, proofFor(OTHER_SAFE), DIGEST, verify),
    ).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses when the verifier rejects the author Safe s proof', async () => {
    const { read } = makeChain();

    expect(
      await canPublish(read, SAFE, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(false)),
    ).toBe(false);
  });

  it('reads the contract, never an owner set', async () => {
    const { read, asked } = makeChain();

    await canPublish(read, SAFE, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(true));

    expect(asked.map((a) => a.fn)).toEqual(['canPublish']);
  });

  it('compares the author Safe case-insensitively', async () => {
    const { read } = makeChain();

    expect(
      await canPublish(
        read,
        SAFE.toLowerCase(),
        PUBLICATION,
        proofFor(SAFE.toUpperCase().replace('0X', '0x')),
        DIGEST,
        makeVerifier(true),
      ),
    ).toBe(true);
  });
});

describe('canPublicationAuthor', () => {
  const makePublicationRead = (author: unknown, throws = false) => {
    const asked: { target: string; fn: string; args: unknown[] }[] = [];
    const readValue: GateValueRead = async (target, _abi, fn, args) => {
      asked.push({ target, fn, args });
      if (fn !== 'authorOf') throw new Error(`unexpected value read ${fn}:${target}`);
      if (throws) throw new Error('rpc down');
      return author;
    };
    return { readValue, asked };
  };

  it('admits the publication-recorded author when that identity proves it', async () => {
    const { readValue, asked } = makePublicationRead(SAFE);
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(
      await canPublicationAuthor(readValue, HEX32, PUBLICATION, proof, DIGEST, verify),
    ).toBe(true);

    expect(asked).toEqual([{ target: PUBLICATION, fn: 'authorOf', args: [HEX32] }]);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('refuses a proof for another signer without asking the verifier', async () => {
    const { readValue } = makePublicationRead(SAFE);
    const verify = makeVerifier(true);

    expect(
      await canPublicationAuthor(
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(OTHER_SAFE),
        DIGEST,
        verify,
      ),
    ).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses the recorded author when the proof does not verify', async () => {
    const { readValue } = makePublicationRead(SAFE);

    expect(
      await canPublicationAuthor(
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(false),
      ),
    ).toBe(false);
  });

  it('refuses zero, malformed and throwing authorOf answers fail-closed', async () => {
    const verify = makeVerifier(true);

    for (const answer of [ZERO, '0x1234', null, undefined, 42]) {
      const { readValue } = makePublicationRead(answer);
      expect(
        await canPublicationAuthor(
          readValue,
          HEX32,
          PUBLICATION,
          proofFor(SAFE),
          DIGEST,
          verify,
        ),
      ).toBe(false);
    }
    expect(verify).not.toHaveBeenCalled();

    const throwing = makePublicationRead(SAFE, true);
    expect(
      await canPublicationAuthor(
        throwing.readValue,
        HEX32,
        PUBLICATION,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(true),
      ),
    ).toBe(false);
  });

  it('reads only the publication authorOf: no drafts log or Safe module list', async () => {
    const { readValue, asked } = makePublicationRead(SAFE);

    await canPublicationAuthor(
      readValue,
      HEX32,
      PUBLICATION,
      proofFor(SAFE),
      DIGEST,
      makeVerifier(true),
    );

    expect(asked.map((a) => a.fn)).toEqual(['authorOf']);
    expect(asked[0].target).toBe(PUBLICATION);
  });

  it('normalises a raw reference through the host normaliser', async () => {
    const { readValue, asked } = makePublicationRead(SAFE);

    await canPublicationAuthor(
      readValue,
      'bafyrawwcid',
      PUBLICATION,
      proofFor(SAFE),
      DIGEST,
      makeVerifier(true),
      { toId: (ref) => `hashed:${ref}` },
    );

    expect(asked[0].args).toEqual(['hashed:bafyrawwcid']);
  });
});

describe('canRead', () => {
  it('admits the author through the drafts log and the proof', async () => {
    const { read, readValue, asked } = makeChain();
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(await canRead(read, readValue, HEX32, PUBLICATION, proof, DIGEST, verify)).toBe(true);

    expect(asked.find((a) => a.fn === 'canRead')!.args).toEqual([HEX32, SAFE]);
    expect(asked.find((a) => a.fn === 'authorOf')!.target).toBe(DRAFTS);
    expect(asked.find((a) => a.fn === 'blocksOf')!.target).toBe(DRAFTS);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
    // Ownership is not a gate question: the read table throws if it is asked.
    expect(asked.some((a) => a.fn === 'isOwner' || a.fn === 'isOwnerAt')).toBe(false);
  });

  it('requires the drafts log for the author path, but not for the generic one', async () => {
    // A Safe with no drafts log cannot be the genesis author. The publication
    // still admitted it, and its own proof is enough.
    const { read, readValue, asked } = makeChain({ modules: false });
    const verify = makeVerifier(true);

    expect(await canRead(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, verify)).toBe(
      true,
    );

    expect(asked.some((a) => a.fn === 'blocksOf')).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('refuses an author whose proof does not verify, without falling through', async () => {
    // The drafts log names the proving Safe, so the author path is the whole
    // answer. A failed author proof is a refusal, not a generic proof.
    const { read, readValue } = makeChain();

    expect(
      await canRead(
        read,
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(false),
      ),
    ).toBe(false);
  });

  it('admits a publication or reviewer identity on canRead and its proof alone', async () => {
    // The drafts log names another Safe, so the author path does not apply.
    const { read, readValue } = makeChain({ author: OTHER_SAFE });
    const verify = makeVerifier(true);

    expect(await canRead(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, verify)).toBe(
      true,
    );
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('refuses when the publication answers no, even with a valid proof', async () => {
    const { read, readValue } = makeChain({ canRead: false });
    const verify = makeVerifier(true);

    expect(await canRead(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, verify)).toBe(
      false,
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it('asks the publication about the proof s signer', async () => {
    const { read, readValue, asked } = makeChain({ author: OTHER_SAFE });

    await canRead(read, readValue, HEX32, PUBLICATION, proofFor(OTHER_SAFE), DIGEST, makeVerifier());

    expect(asked.find((a) => a.fn === 'canRead')!.args).toEqual([HEX32, OTHER_SAFE]);
  });

  it('refuses a proof the verifier does not accept for its signer', async () => {
    // A verifier bound to SAFE rejects a proof signed for OTHER_SAFE; the
    // publication admitted OTHER_SAFE, but the proof is not one it accepts.
    const { read, readValue } = makeChain({ author: OTHER_SAFE });
    const verify = makeVerifier((proof) => same(proof.signer, SAFE));

    expect(
      await canRead(read, readValue, HEX32, PUBLICATION, proofFor(OTHER_SAFE), DIGEST, verify),
    ).toBe(false);
  });

  it('refuses when canRead throws', async () => {
    const { read, readValue } = makeChain({ canReadThrows: true });

    expect(
      await canRead(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(false);
  });

  describe('genesis normalisation', () => {
    beforeAll(() => {
      // toBytes32Id hashes non-hex32 references through the ethers v5 global
      // that the Lit Action runtime injects; stand one in for the test.
      vi.stubGlobal('ethers', {
        utils: {
          toUtf8Bytes: (s: string) => new TextEncoder().encode(s),
          keccak256: () => HEX32,
        },
      });
    });

    it('hashes a raw CID reference into bytes32 before the canRead read', async () => {
      const { read, readValue, asked } = makeChain();

      await canRead(
        read,
        readValue,
        'bafyrawwcid',
        PUBLICATION,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(asked.find((a) => a.fn === 'canRead')!.args).toEqual([HEX32, SAFE]);
      expect(asked.find((a) => a.fn === 'blocksOf')!.args).toEqual([HEX32]);
    });

    it('passes an already-hashed 0x+64hex reference through unchanged', async () => {
      const { read, readValue, asked } = makeChain();

      await canRead(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier());

      expect(asked.find((a) => a.fn === 'canRead')!.args).toEqual([HEX32, SAFE]);
    });
  });
});

describe('canRead without an ethers runtime', () => {
  it('uses the normaliser the host supplies, never the global', async () => {
    vi.unstubAllGlobals();
    expect(typeof (globalThis as { ethers?: unknown }).ethers).toBe('undefined');

    const { read, readValue, asked } = makeChain();
    const toId = (ref: string) => `hashed:${ref}`;

    expect(
      await canRead(
        read,
        readValue,
        'bafyrawwcid',
        PUBLICATION,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
        { toId },
      ),
    ).toBe(true);
    expect(asked.find((a) => a.fn === 'canRead')!.args).toEqual(['hashed:bafyrawwcid', SAFE]);
  });
});

describe('canReview', () => {
  it('asks the publication only, with the normalised genesis and the signer', async () => {
    const seen: { target: string; fn: string; args: unknown[] }[] = [];
    const reviewRead: GateRead = async (target, _abi, fn, args) => {
      seen.push({ target, fn, args });
      if (fn === 'canReview') return true;
      throw new Error(`unexpected read ${fn}`);
    };
    expect(await canReview(reviewRead, HEX32, PUBLICATION, SAFE)).toBe(true);
    expect(seen).toEqual([{ target: PUBLICATION, fn: 'canReview', args: [HEX32, SAFE] }]);
  });

  it('refuses an address the publication does not list as a reviewer', async () => {
    const read: GateRead = async (_target, _abi, fn) => {
      if (fn === 'canReview') return false;
      throw new Error(`unexpected read ${fn}`);
    };
    expect(await canReview(read, HEX32, PUBLICATION, SAFE)).toBe(false);
  });

  it('hashes a raw reference through the host normaliser', async () => {
    let seen: unknown[] | undefined;
    const read: GateRead = async (_target, _abi, fn, args) => {
      if (fn === 'canReview') seen = args;
      return true;
    };
    await canReview(read, 'bafyrawwcid', PUBLICATION, SAFE, (ref) => `hashed:${ref}`);
    expect(seen).toEqual(['hashed:bafyrawwcid', SAFE]);
  });
});

interface PreviewOptions {
  reviewer?: boolean;
  /** The module's own `safe()` answer. */
  publicationSafe?: unknown;
  hasAgreement?: boolean;
  hasOffer?: boolean;
  reviewerThrows?: boolean;
  safeThrows?: boolean;
  agreementThrows?: boolean;
  /** The publication's `authorOf(genesis)`; the recorded author. Default: unknown. */
  authorOf?: unknown;
  /** The drafts log's `authorOf(genesis)`; defaults to the publication's answer. */
  draftsAuthorOf?: unknown;
  /** `blocksOf(genesis)`; defaults to a positive append block. */
  blocks?: unknown;
  /** Whether the author Safe runs an owner-history module. */
  history?: boolean;
  /** The module's `authorOf` read throws. */
  authorOfThrows?: boolean;
  /** The drafts log throws when its modules are resolved. */
  authorPathThrows?: boolean;
}

/**
 * One preview chain: the module answers canReview, authorOf, safe() and the
 * agreement/offer questions; the author Safe answers module resolution and its
 * drafts log. Any ownership read is unexpected and throws.
 */
const makePreviewChain = (options: PreviewOptions = {}) => {
  const local: { target: string; fn: string; args: unknown[] }[] = [];
  const history = options.history ?? true;
  const read: GateRead = async (target, _abi, fn, args) => {
    local.push({ target, fn, args });
    if (fn === 'canReview') {
      if (options.reviewerThrows) throw new Error('rpc down');
      return options.reviewer ?? false;
    }
    if (fn === 'supportsInterface') {
      if (args[0] === DRAFTS_MODULE_INTERFACE_ID) return same(target, DRAFTS);
      if (args[0] === OWNER_HISTORY_MODULE_INTERFACE_ID) return history && same(target, HISTORY);
      return false;
    }
    if (fn === 'hasAgreement') {
      if (options.agreementThrows) throw new Error('rpc down');
      return options.hasAgreement ?? false;
    }
    if (fn === 'hasOffer') return options.hasOffer ?? false;
    throw new Error(`unexpected boolean read ${fn}:${target}`);
  };
  const readValue: GateValueRead = async (target, _abi, fn, args) => {
    local.push({ target, fn, args });
    if (fn === 'safe') {
      if (options.safeThrows) throw new Error('safe read down');
      return options.publicationSafe ?? PUB_SAFE;
    }
    if (fn === 'authorOf') {
      if (options.authorOfThrows && same(target, PUBLICATION))
        throw new Error('authorOf read down');
      if (options.authorPathThrows && same(target, DRAFTS)) throw new Error('drafts log down');
      if (same(target, DRAFTS)) return options.draftsAuthorOf ?? options.authorOf ?? ZERO;
      return options.authorOf ?? ZERO;
    }
    if (fn === 'getModulesPaginated') return [[DRAFTS, ...(history ? [HISTORY] : [])], ZERO];
    if (fn === 'blocksOf') return options.blocks ?? [1, APPEND_BLOCK];
    throw new Error(`unexpected value read ${fn}:${target}`);
  };
  return { read, readValue, asked: local };
};

describe('canPreview', () => {
  it('admits a listed reviewer whose proof verifies, without the author or Safe reads', async () => {
    const { read, readValue, asked } = makePreviewChain({ reviewer: true });
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(await canPreview(read, readValue, HEX32, PUBLICATION, proof, DIGEST, verify)).toBe(true);

    expect(asked.find((a) => a.fn === 'canReview')!.args).toEqual([HEX32, SAFE]);
    expect(asked.some((a) => a.fn === 'hasAgreement')).toBe(true);
    expect(asked.some((a) => a.fn === 'hasOffer')).toBe(true);
    expect(asked.some((a) => a.fn === 'authorOf')).toBe(false);
    expect(asked.some((a) => a.fn === 'safe')).toBe(false);
    expect(asked.some((a) => a.fn === 'getModulesPaginated')).toBe(false);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('refuses a listed reviewer whose proof does not verify', async () => {
    const { read, readValue } = makePreviewChain({ reviewer: true });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(false)),
    ).toBe(false);
  });

  it('admits the author Safe through its drafts log and its proof', async () => {
    const { read, readValue, asked } = makePreviewChain({
      authorOf: SAFE,
      hasOffer: true,
    });
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(await canPreview(read, readValue, HEX32, PUBLICATION, proof, DIGEST, verify)).toBe(true);

    expect(asked.find((a) => a.fn === 'authorOf')!.target).toBe(PUBLICATION);
    expect(asked.find((a) => a.fn === 'blocksOf')!.target).toBe(DRAFTS);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('admits the author when the Safe runs no owner-history module', async () => {
    // The append block is provenance; nothing needs a history module any more.
    const { read, readValue, asked } = makePreviewChain({
      authorOf: SAFE,
      history: false,
      blocks: [1, APPEND_BLOCK],
      hasAgreement: true,
    });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(true);
    expect(asked.some((a) => a.fn === 'isOwner' || a.fn === 'isOwnerAt')).toBe(false);
  });

  it('refuses an author whose proof does not verify', async () => {
    const { read, readValue } = makePreviewChain({
      authorOf: SAFE,
      hasOffer: true,
    });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(false)),
    ).toBe(false);
  });

  it('refuses the author when neither an agreement nor an offer is in force', async () => {
    const { read, readValue, asked } = makePreviewChain({
      authorOf: SAFE,
      hasAgreement: false,
      hasOffer: false,
    });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'authorOf')).toBe(false);
    expect(asked.some((a) => a.fn === 'safe')).toBe(false);
    expect(asked.some((a) => a.fn === 'getModulesPaginated')).toBe(false);
  });

  it('refuses when the publication s authorOf and the drafts log disagree', async () => {
    const { read, readValue } = makePreviewChain({
      authorOf: SAFE,
      draftsAuthorOf: OTHER_SAFE,
      hasOffer: true,
    });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(false);
  });

  it('refuses the author path when authorOf answers the zero address', async () => {
    const { read, readValue, asked } = makePreviewChain({
      authorOf: ZERO,
      hasOffer: true,
    });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(false);
    // No usable Safe was named, so no author-side read was spent.
    expect(asked.some((a) => a.fn === 'getModulesPaginated')).toBe(false);
    expect(asked.some((a) => a.fn === 'blocksOf')).toBe(false);
  });

  it('admits the publication Safe while an offer is open', async () => {
    const { read, readValue, asked } = makePreviewChain({ hasOffer: true });
    const proof = proofFor(PUB_SAFE);
    const verify = makeVerifier(true);

    expect(await canPreview(read, readValue, HEX32, PUBLICATION, proof, DIGEST, verify)).toBe(true);

    expect(asked.find((a) => a.fn === 'safe')!.target).toBe(PUBLICATION);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('admits the publication Safe under an agreement', async () => {
    const { read, readValue } = makePreviewChain({ hasAgreement: true });

    expect(
      await canPreview(
        read,
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(),
      ),
    ).toBe(true);
  });

  it('refuses a publication Safe proof that does not verify', async () => {
    const { read, readValue } = makePreviewChain({ hasOffer: true });

    expect(
      await canPreview(
        read,
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(false),
      ),
    ).toBe(false);
  });

  it('refuses a proof for another identity on the owner path without verifying it', async () => {
    const { read, readValue } = makePreviewChain({ hasOffer: true });
    const verify = makeVerifier(true);

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, verify),
    ).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses the publication Safe s proof when neither agreement nor offer holds', async () => {
    const { read, readValue } = makePreviewChain({ hasAgreement: false, hasOffer: false });
    const verify = makeVerifier(true);

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(PUB_SAFE), DIGEST, verify),
    ).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses when a read throws — a transport error never opens the preview', async () => {
    const reviewerDown = makePreviewChain({ reviewerThrows: true, hasOffer: true });
    expect(
      await canPreview(
        reviewerDown.read,
        reviewerDown.readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(),
      ),
    ).toBe(true);

    // The agreement read fails and there is no offer: the deal question is
    // unanswerable, so the preview is refused rather than let through.
    const agreementDown = makePreviewChain({ agreementThrows: true });
    expect(
      await canPreview(
        agreementDown.read,
        agreementDown.readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(),
      ),
    ).toBe(false);
  });

  it('refuses a non-boolean answer', async () => {
    const { read, readValue } = makePreviewChain({ reviewer: 'true' as unknown as boolean });

    expect(
      await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier()),
    ).toBe(false);
  });

  it('admits a listed reviewer even when safe() and authorOf would revert', async () => {
    const { read, readValue, asked } = makePreviewChain({
      reviewer: true,
      safeThrows: true,
      authorOfThrows: true,
    });

    expect(await canPreview(read, readValue, HEX32, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier())).toBe(
      true,
    );
    expect(asked.some((a) => a.fn === 'safe')).toBe(false);
    expect(asked.some((a) => a.fn === 'getModulesPaginated')).toBe(false);
  });

  it('refuses a throwing author path and still asks the owner path', async () => {
    const { read, readValue, asked } = makePreviewChain({
      authorOf: SAFE,
      authorPathThrows: true,
      hasOffer: true,
    });

    expect(
      await canPreview(
        read,
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(),
      ),
    ).toBe(true);
    expect(asked.find((a) => a.fn === 'safe')!.target).toBe(PUBLICATION);
  });

  it('refuses an owner path when the module names no usable Safe', async () => {
    const { read, readValue, asked } = makePreviewChain({
      publicationSafe: '0x0',
      hasOffer: true,
    });

    expect(
      await canPreview(
        read,
        readValue,
        HEX32,
        PUBLICATION,
        proofFor(PUB_SAFE),
        DIGEST,
        makeVerifier(),
      ),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'safe')).toBe(true);
  });

  it('normalises a raw reference before the canReview read', async () => {
    const { read, readValue, asked } = makePreviewChain({ reviewer: true });

    await canPreview(
      read,
      readValue,
      'bafyrawwcid',
      PUBLICATION,
      proofFor(SAFE),
      DIGEST,
      makeVerifier(),
      { toId: (ref) => `hashed:${ref}` },
    );

    expect(asked.find((a) => a.fn === 'canReview')!.args).toEqual(['hashed:bafyrawwcid', SAFE]);
  });
});

describe('isOutOfForce', () => {
  it('is not out of force while the publication holds an agreement on the genesis', async () => {
    const seen: { target: string; fn: string; args: unknown[] }[] = [];
    const agreementRead: GateRead = async (target, _abi, fn, args) => {
      seen.push({ target, fn, args });
      if (fn === 'hasAgreement') return true;
      throw new Error(`unexpected read ${fn}`);
    };
    expect(await isOutOfForce(agreementRead, HEX32, PUBLICATION)).toBe(false);
    expect(seen).toEqual([{ target: PUBLICATION, fn: 'hasAgreement', args: [HEX32] }]);
  });

  it('is out of force when hasAgreement answers false, so the page can be removed as a repair', async () => {
    const read: GateRead = async (_target, _abi, fn) => {
      if (fn === 'hasAgreement') return false;
      throw new Error(`unexpected read ${fn}`);
    };
    expect(await isOutOfForce(read, HEX32, PUBLICATION)).toBe(true);
  });

  it('answers false when the read throws — a transport error never makes a page removable', async () => {
    const read: GateRead = async () => {
      throw new Error('rpc timeout');
    };
    expect(await isOutOfForce(read, HEX32, PUBLICATION)).toBe(false);
  });
});

describe('canAuthor / canAuthorVerdict', () => {
  it('admits a proof by the author Safe over the append block', async () => {
    const { read, readValue, asked } = makeChain();
    const proof = proofFor(SAFE);
    const verify = makeVerifier(true);

    expect(await canAuthor(read, readValue, HEX32, SAFE, proof, DIGEST, verify)).toBe(true);

    expect(asked.find((a) => a.fn === 'authorOf')!.target).toBe(DRAFTS);
    expect(asked.find((a) => a.fn === 'blocksOf')!.args).toEqual([HEX32]);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('refuses when the verifier rejects the proof', async () => {
    const { read, readValue } = makeChain();

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(false)),
    ).toBe(false);
  });

  it('refuses a proof for another signer without asking the verifier', async () => {
    const { read, readValue } = makeChain();
    const verify = makeVerifier(true);

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(OTHER_SAFE), DIGEST, verify),
    ).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('judges no owner set: a rotated owner is irrelevant', async () => {
    // The Safe's own threshold is the ownership rule, inside the verifier. The
    // read table throws if any owner read is attempted.
    const { read, readValue, asked } = makeChain();

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(true);
    expect(asked.some((a) => a.fn === 'isOwner' || a.fn === 'isOwnerAt')).toBe(false);
  });

  it('refuses a genesis the Safe drafts log does not name, before any block read', async () => {
    const { read, readValue, asked } = makeChain({ author: OTHER_SAFE });

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'authorOf')).toBe(true);
    expect(asked.some((a) => a.fn === 'blocksOf')).toBe(false);
  });

  it('compares the named Safe case-insensitively', async () => {
    const { read, readValue } = makeChain({ author: SAFE.toUpperCase().replace('0X', '0x') });

    expect(
      await canAuthor(
        read,
        readValue,
        HEX32,
        SAFE.toLowerCase(),
        proofFor(SAFE.toLowerCase()),
        DIGEST,
        makeVerifier(true),
      ),
    ).toBe(true);
  });

  it('refuses an unknown genesis — DraftsModuleV1 answers zero rather than reverting', async () => {
    const { read, readValue, asked } = makeChain({ author: ZERO });

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'blocksOf')).toBe(false);
  });

  it('refuses without reading the log when the Safe runs two drafts modules', async () => {
    const { read, readValue, asked } = makeChain({ ambiguousDrafts: true });

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'authorOf')).toBe(false);
  });

  it('refuses a Safe whose module list cannot be read', async () => {
    const { read, readValue, asked } = makeChain({ modules: false });

    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
    expect(asked.some((a) => a.fn === 'blocksOf')).toBe(false);
  });

  it('holds for a draft no publication knows — the case canPublish cannot answer', async () => {
    const { read, readValue } = makeChain();
    const noWhitelist: GateRead = async (_target, _abi, fn) => {
      if (fn === 'canPublish') return false;
      throw new Error(`unexpected read ${fn}`);
    };

    expect(
      await canPublish(noWhitelist, SAFE, PUBLICATION, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(false);
    expect(
      await canAuthor(read, readValue, HEX32, SAFE, proofFor(SAFE), DIGEST, makeVerifier(true)),
    ).toBe(true);
  });

  it('normalises a raw reference before the authorOf read', async () => {
    const { read, readValue, asked } = makeChain();

    await canAuthor(read, readValue, 'bafyrawwcid', SAFE, proofFor(SAFE), DIGEST, makeVerifier(), {
      toId: (r) => `hashed:${r}`,
    });

    expect(asked.find((a) => a.fn === 'authorOf')!.args).toEqual(['hashed:bafyrawwcid']);
  });

  // `canAuthor` is `canAuthorVerdict(...).ok`, so every decision above is also
  // the verdict's. These test what the verdict REPORTS: the append block, the
  // module answers, and the entry author, and that `ownerSet` is gone.
  describe('canAuthorVerdict — what it reports', () => {
    it('reports the append block and the answers it judged from', async () => {
      const { read, readValue } = makeChain();
      const proof = proofFor(SAFE);
      const verify = makeVerifier(true);

      const verdict = await canAuthorVerdict(read, readValue, HEX32, SAFE, proof, DIGEST, verify);

      expect(verdict).toEqual({
        ok: true,
        block: APPEND_BLOCK,
        modules: { drafts: DRAFTS, ownerHistory: HISTORY },
        author: SAFE,
      });
      expect('ownerSet' in verdict).toBe(false);
      expect(verify).toHaveBeenCalledWith(proof, DIGEST);
    });

    it('reports block 0 as provenance', async () => {
      const { read, readValue } = makeChain({ blocks: [0] });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(true);
      expect(verdict.block).toBe(0);
      expect(verdict.modules).toEqual({ drafts: DRAFTS, ownerHistory: HISTORY });
      expect(verdict.author).toBe(SAFE);
    });

    it('reports no block when the drafts log answers no usable list', async () => {
      const { read, readValue } = makeChain({ blocks: 'not-a-list' });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(true);
      expect(verdict.block).toBeUndefined();
      expect(verdict.modules).toEqual({ drafts: DRAFTS, ownerHistory: HISTORY });
      expect(verdict.author).toBe(SAFE);
    });

    it('reports the block on a refusal too', async () => {
      const { read, readValue } = makeChain();

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(false),
      );

      expect(verdict.ok).toBe(false);
      expect(verdict.block).toBe(APPEND_BLOCK);
      expect(verdict.author).toBe(SAFE);
    });

    it('reports the modules without an owner history when the Safe runs none', async () => {
      const { read, readValue } = makeChain({ history: false, blocks: [1, APPEND_BLOCK] });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(true);
      expect(verdict.modules).toEqual({ drafts: DRAFTS });
      expect('ownerHistory' in verdict.modules!).toBe(false);
    });

    it('reports the module reason, and no modules, when the lookup answers nothing', async () => {
      const { read, readValue } = makeChain({ ambiguousDrafts: true });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(false);
      expect(verdict.modules).toBeUndefined();
      expect(verdict.modulesError).toBe('ambiguous-drafts-module');
      expect(verdict.block).toBeUndefined();
      expect(verdict.author).toBeUndefined();
    });

    it('reports the modules but no author when the log names no genesis', async () => {
      const { read, readValue } = makeChain({ author: ZERO });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(false);
      expect(verdict.modules).toEqual({ drafts: DRAFTS, ownerHistory: HISTORY });
      expect(verdict.author).toBeUndefined();
      expect(verdict.block).toBeUndefined();
    });

    it('reports the other Safe s name, and no block, when the log is not this Safe s', async () => {
      const { read, readValue } = makeChain({ author: OTHER_SAFE });

      const verdict = await canAuthorVerdict(
        read,
        readValue,
        HEX32,
        SAFE,
        proofFor(SAFE),
        DIGEST,
        makeVerifier(),
      );

      expect(verdict.ok).toBe(false);
      expect(verdict.author).toBe(OTHER_SAFE);
      expect(verdict.block).toBeUndefined();
    });
  });
});

describe('canReset', () => {
  const noRead: GateRead = async () => {
    throw new Error('a reset must not read the chain');
  };

  it('admits the publication Safe s own proof and asks the chain nothing', async () => {
    const proof = proofFor(PUBLICATION);
    const verify = makeVerifier(true);

    expect(await canReset(noRead, PUBLICATION, proof, DIGEST, verify)).toBe(true);
    expect(verify).toHaveBeenCalledWith(proof, DIGEST);
  });

  it('refuses a proof for another Safe without asking the verifier', async () => {
    const verify = makeVerifier(true);

    expect(await canReset(noRead, PUBLICATION, proofFor(SAFE), DIGEST, verify)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses when the publication Safe s proof does not verify', async () => {
    expect(
      await canReset(noRead, PUBLICATION, proofFor(PUBLICATION), DIGEST, makeVerifier(false)),
    ).toBe(false);
  });
});
