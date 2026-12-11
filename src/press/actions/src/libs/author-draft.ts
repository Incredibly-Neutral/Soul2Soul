// Author draft — GATES-1 for one genesis, by the author Safe that keeps it.
//
// The decision is `canAuthorVerdict` in @s2s/soul2soul-shared/gates: the gate
// resolves the Safe's drafts log and owner-history module from the Safe's own
// enabled-module list, requires the drafts log to name that Safe, and verifies
// the caller's proof over the auth digest. Ownership is the Safe's own threshold,
// answered inside the verifier. None of that is decided here and none of it is
// read twice: the verdict carries the drafts module it read from, the entry
// author it read and the append block, so this file neither resolves the Safe's
// modules a second time (chain calls, and a module set that could rotate in
// between) nor reads anything it was not handed.
//
// What this file adds is the PIN, and the pin is the append-block path. When the
// gate reported a positive block, the entry is read at that same block, so the
// ciphertext this opens and the version the verdict saw are one version; reading
// at the head would let a version appended between the two reads be the one
// decrypted. When the gate reported no usable block there is no height to pin
// to, and the entry is read at the head. The trace carries the block and the
// modules the verdict read, nothing else.
//
// The caller-supplied Safe is bound twice over: the drafts log must name it for
// the genesis, and the blob's own signed `public.author` must equal it. A Safe
// can log another author's genesis and ciphertext CID in its own module, and
// only the blob's signed author refuses that.
//
// Every dependency is injected (gate, verifier, read, cat, decryptor), so the
// decisions below run in a unit test without an enclave. The wiring is
// decrypt/main.ts.
//
// Log hygiene: this file logs nothing. The trace it returns is the action's
// returned value (stdout), and the plaintext, the ciphertext, the signature and
// the key must never appear in it.

import {
  type AuthorModulesError,
  type CanAuthorVerdict,
  type GateProof,
  type ProofVerifier,
} from '@s2s/soul2soul-shared/gates';
import { toBytes32Id, verifyBodyHash } from '@s2s/soul2soul-shared/lit-actions';
import { storedBody } from './item-integrity';

const ZERO_ADDRESS = /^0x0{40}$/i;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Why the Safe's module lookup refused, in this action's words. The gate answers
 * a reason code; the action keeps the distinct message the string action had, so
 * a refusal still says whether the Safe runs no drafts log or two.
 */
const MODULE_REFUSALS: Record<AuthorModulesError, string> = {
  'unreadable-module-list': 'cannot read the author Safe module list',
  'no-enabled-modules': 'author Safe has no enabled modules',
  'no-drafts-module': 'no drafts module on the author Safe',
  'ambiguous-drafts-module': 'two drafts modules answer on the author Safe',
  'no-owner-history-module':
    'no owner history module on the author Safe: the append block cannot be judged',
  'ambiguous-owner-history-module': 'two owner history modules answer on the author Safe',
};

// DraftsModuleV1.fetch — the drafts log's own entry read, which unlike the
// publication module's carries `versionCount`.
const ENTRY_ABI = [
  'function fetch(bytes32 genesis) view returns (tuple(bytes32 genesis, address author, string cid, uint256 timestamp, uint256 versionCount))',
];

export interface DraftEntry {
  genesis: string;
  author: string;
  cid: string;
  timestamp: unknown;
  versionCount: unknown;
}

/** A contract read, optionally pinned to a block (`undefined` = at head). */
export type DraftRead = (
  target: string,
  abi: any,
  fn: string,
  args: unknown[],
  block?: number,
) => Promise<any>;

export interface AuthorDraftInput {
  pkpId: string;
  genesis: string;
  authorSafe: string;
  /** The caller's proof for the author Safe, over the digest below. */
  proof: GateProof;
  /** The digest the proof was signed over — `authDigest()` in the action. */
  digest: string;
}

/**
 * What the action needs from its runtime, injected for testability.
 *
 * `canAuthorVerdict` is `canAuthorVerdict` bound in ./gates: the whole author
 * question, answered in one call, carrying the modules, the entry author and the
 * judged block. `verifyProof` is `bindVerifyProof` for this run's chain.
 * `read` is `evmRead` on L2 and its trailing block argument is the pin. `cat`
 * is the gateway; `decrypt` is `Lit.Actions.Decrypt`.
 */
export interface AuthorDraftDeps {
  canAuthorVerdict: (
    genesis: string,
    authorSafe: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
  ) => Promise<CanAuthorVerdict>;
  verifyProof: ProofVerifier;
  read: DraftRead;
  cat: (cid: string) => Promise<string>;
  decrypt: (ciphertext: unknown) => Promise<unknown>;
}

/** One line of the returned trace. Never carries plaintext, ciphertext, a signature or a key. */
export interface TraceStep {
  step: string;
  address?: string;
  block?: number;
  /** On the `appendBlock` step: the modules the verdict was read from. */
  modules?: CanAuthorVerdict['modules'];
}

export interface AuthorDraftData {
  /** The string the author signed, exactly as decrypted — the hash input. */
  plaintext: string;
  /** The Safe the drafts log names as this genesis's author. */
  author: string;
  /** CID of the version read at the judged block. */
  cid: string;
}

export type AuthorDraftOutcome =
  | { ok: true; data: AuthorDraftData; trace: TraceStep[] }
  | { ok: false; error: string; trace: TraceStep[] };

const sameAddress = (a: unknown, b: unknown): boolean =>
  String(a).toLowerCase() === String(b).toLowerCase();

/** A version count of zero is the module's "no such draft" answer, in any of its shapes. */
const isZeroCount = (count: unknown): boolean =>
  count === 0 ||
  count === '0' ||
  (typeof (count as { isZero?: unknown })?.isZero === 'function' &&
    (count as { isZero: () => boolean }).isZero());

/**
 * Decrypt an author's draft, or refuse. See the header for the pin.
 */
export const decryptAuthorDraft = async (
  input: AuthorDraftInput,
  deps: AuthorDraftDeps,
): Promise<AuthorDraftOutcome> => {
  const trace: TraceStep[] = [];
  const step = (name: string, address?: unknown): void => {
    trace.push(address ? { step: name, address: String(address) } : { step: name });
  };
  const refuse = (error: string): AuthorDraftOutcome => ({ ok: false, error, trace });

  try {
    const genesisId = toBytes32Id(String(input.genesis ?? ''));
    step('genesis', genesisId);

    const safe = String(input.authorSafe ?? '');
    if (!ADDRESS_RE.test(safe) || ZERO_ADDRESS.test(safe)) {
      return refuse('author Safe is not an address');
    }

    // GATES-1 over the caller's proof, and the block this action is pinned to
    // when there is one.
    const verdict = await deps.canAuthorVerdict(
      genesisId,
      safe,
      input.proof,
      input.digest,
      deps.verifyProof,
    );
    // The block when the gate reached one, and the modules it read. A refusal
    // can still name a block, so the step is emitted whenever there is either.
    if (verdict.block !== undefined || verdict.modules !== undefined) {
      trace.push({
        step: 'appendBlock',
        ...(verdict.block !== undefined ? { block: verdict.block } : {}),
        ...(verdict.modules !== undefined ? { modules: verdict.modules } : {}),
      });
    }

    // The gate decided from these; use them rather than resolving the Safe's
    // modules again. Each refusal keeps its own words.
    if (verdict.modulesError) {
      return refuse(MODULE_REFUSALS[verdict.modulesError] ?? 'cannot resolve the author Safe modules');
    }
    if (!verdict.modules) return refuse('cannot resolve the author Safe modules');
    if (verdict.author === undefined) return refuse('unknown draft');
    if (!sameAddress(verdict.author, safe)) return refuse('draft belongs to another Safe');
    step('draft', verdict.author);
    if (!verdict.ok) return refuse('proof does not verify for the author Safe');

    // The pin: the entry is the one the gate judged, not the current head. With
    // no positive block there is nothing to pin to, so the entry is read at the
    // head.
    const pin = verdict.block !== undefined && verdict.block > 0 ? verdict.block : undefined;
    const entry: DraftEntry = await deps.read(
      verdict.modules.drafts,
      ENTRY_ABI,
      'fetch',
      [genesisId],
      pin,
    );

    if (isZeroCount(entry?.versionCount)) return refuse('unknown draft');

    const author = String(entry.author);
    if (ZERO_ADDRESS.test(author) || !sameAddress(author, safe)) {
      return refuse('draft belongs to another Safe');
    }

    const item = JSON.parse(await deps.cat(String(entry.cid)));
    step('item');

    if (item.encryption !== true) return refuse('not an encrypted item');

    // The address is the last colon-separated segment, so an item pinned with an
    // older scheme-prefixed author still matches; nothing writes that form now.
    const blobAuthor = String(item.public?.author ?? '')
      .split(':')
      .pop();
    if (!sameAddress(blobAuthor, safe)) return refuse('item author is not the draft author');
    step('blobAuthor', blobAuthor);

    // The ciphertext is the body this press reads everywhere: `bodies.s2s` on a
    // v2 item, whose envelope carries the per-key body map, and `body` on a v1
    // item, whose envelope keeps the single body. The write path stores the
    // encryptor's result as JSON text (`assertCiphertext` makes every stored
    // body parse), so the value Lit receives is what that text parses to — the
    // same parse `libs/decrypt.ts` does before `Lit.Actions.Decrypt`. An item
    // carrying neither body, or one whose body is not JSON, is refused here
    // rather than reaching Lit.
    const stored = storedBody(item);
    if (stored === undefined) return refuse('item carries no s2s body');

    let ciphertext: unknown;
    try {
      ciphertext = JSON.parse(stored);
    } catch {
      return refuse('item s2s body is not JSON');
    }

    const res = await deps.decrypt(ciphertext);
    const plaintext =
      typeof res === 'string'
        ? res
        : typeof (res as { decrypted?: unknown })?.decrypted === 'string'
          ? (res as { decrypted: string }).decrypted
          : null;
    if (plaintext === null) return refuse('decrypt returned no plaintext');
    step('decrypt');

    if (!verifyBodyHash(plaintext, String(item.public?.plaintextHash ?? ''))) {
      return refuse('plaintext does not match the signed hash');
    }
    step('plaintextHash');

    return { ok: true, data: { plaintext, author, cid: String(entry.cid) }, trace };
  } catch (error) {
    return refuse(
      'decrypt failed: ' + String((error as Error)?.message ?? error).slice(0, 160),
    );
  }
};
