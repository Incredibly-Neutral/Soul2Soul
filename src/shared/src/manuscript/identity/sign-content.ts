// ============================================================================
// buildSignedContentItem — produce a signed S2SContentItem from raw inputs
// ============================================================================

import { ethersUtils } from './ethers-ambient';
import { jcs, keccakOfJson, keccakOfString } from './jcs';
import { signingEnvelope } from './signing-view';
import {
  type AnyS2SContentItem,
  type S2SContentItem,
  type S2SContentItemV3,
  type S2SPublicContent,
  type S2SPublicContentV2,
  type S2SProof,
  type S2SContentBody,
  type Address,
  S2S_BODIES_KEY,
  S2S_DOMAIN,
} from '../types';

/**
 * Signer abstraction — any object that can produce an EIP-712 typed data signature.
 * Works with viem WalletClient, ethers Wallet, or a raw signing function.
 */
export interface TypedDataSigner {
  signTypedData(
    domain: Record<string, unknown>,
    types: Record<string, { name: string; type: string }[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
  getAddress(): string;
}

/**
 * Signs an S2S digest through a Safe instead of an EOA. `sign` receives the
 * digest (the objectId) and returns the packed ERC-1271 Safe signature — see
 * `signSafeMessage` in `../../signature`.
 */
export interface SafeSignatureSigner {
  safe: string;
  sign: (digest: string) => Promise<string>;
}

/**
 * Build a fully signed S2SContentItem.
 *
 * The order is load-bearing: hash → digest(=objectId) → sign → encrypt
 * The objectId exists at sign time; the CID does not.
 *
 * The returned item is storage layout v3 on the v2 envelope: one body per key
 * holder, keyed by the key holder's name. This function seals only the
 * protocol's body (`s2s`); a publication with its own key adds its entry to
 * `bodies` afterwards. The envelope is unaffected — signing still goes through
 * the v2 struct.
 *
 * A v1 envelope keeps the layout it was written with: a single `body`. v3
 * storage is pinned to the v2 envelope, so a v1 item is never rewritten into a
 * body map and its frozen bytes stay frozen.
 *
 * NOTE on EIP-712 shape: the struct commits tagsHash/attributesHash (bytes32)
 * rather than the raw arrays. This function computes those hashes from
 * the tags/attributes fields on the public metadata before signing.
 *
 * Two envelope versions: a `specVersion` of '2' takes creationDate + modifiedDate
 * and signs the S2SContentV2 struct; anything else takes createdAt and signs
 * S2SContent exactly as before. The input types pin the literal, so a v1
 * specVersion carrying the two dates does not compile.
 *
 * @param author - the author Safe's address. Used exactly as given when supplied:
 *                 the objectId is the digest of these bytes, so normalising one
 *                 here would change what the author signed. Omitted, it is
 *                 safeSigner.safe when signing through a Safe, otherwise
 *                 signer.getAddress().
 * @param safeSigner - optional ERC-1271 path. When given, the objectId is passed
 *                 to its `sign` and `proof` records the Safe with
 *                 `scheme: 'erc1271'`; without it the EOA path is unchanged and
 *                 `scheme` is left absent (readers treat absent as `'eoa'`).
 */
export type PublicInputV1 = Omit<S2SPublicContent, 'author' | 'plaintextHash' | 'specVersion'> & {
  specVersion: '1';
};
export type PublicInputV2 = Omit<
  S2SPublicContentV2,
  'author' | 'plaintextHash' | 'specVersion'
> & { specVersion: '2' };

export async function buildSignedContentItem(
  pub: PublicInputV2,
  body: S2SContentBody,
  signer: TypedDataSigner,
  encryptFn: (plaintext: string) => Promise<string> | string,
  author?: string,
  safeSigner?: SafeSignatureSigner,
): Promise<S2SContentItemV3>;
export async function buildSignedContentItem(
  pub: PublicInputV1,
  body: S2SContentBody,
  signer: TypedDataSigner,
  encryptFn: (plaintext: string) => Promise<string> | string,
  author?: string,
  safeSigner?: SafeSignatureSigner,
): Promise<S2SContentItem>;
export async function buildSignedContentItem(
  pub: PublicInputV1 | PublicInputV2,
  body: S2SContentBody,
  signer: TypedDataSigner,
  encryptFn: (plaintext: string) => Promise<string> | string,
  author?: string,
  safeSigner?: SafeSignatureSigner,
): Promise<AnyS2SContentItem> {
  const utils = ethersUtils();
  // 1. Canonicalize the body and compute plaintextHash
  const bodyJson = jcs(body);
  const plaintextHash = keccakOfString(bodyJson);

  // 2. Assemble the public metadata for the envelope version in play.
  //    v1 keeps createdAt and the exact field set it always had.
  // The signed field is a bare address; a caller's string is taken as given.
  // With a Safe signer the Safe is the author, so an omitted `author` defaults
  // to it rather than to the EOA that no longer signs.
  const authorAddr = (author ?? safeSigner?.safe ?? signer.getAddress()) as Address;
  const shared = {
    specVersion: pub.specVersion,
    author: authorAddr,
    postType: pub.postType,
    mediaType: pub.mediaType,
    parent: pub.parent,
    position: pub.position,
    publication: pub.publication,
    locale: pub.locale,
    base: pub.base,
    tags: pub.tags,
    attributes: pub.attributes,
    plaintextHash,
  };
  const publicPart: S2SPublicContent | S2SPublicContentV2 =
    pub.specVersion === '2'
      ? {
          ...shared,
          creationDate: pub.creationDate,
          modifiedDate: pub.modifiedDate,
          // Public but UNSIGNED: it rides on the stored public part and is
          // deliberately absent from S2S_TYPES_V2, so the signing view below is
          // built without it and the objectId is identical with and without a
          // label. Written only when there is one, which keeps an unlabelled
          // part byte-identical to one written before the field existed.
          ...labelField(pub.label),
        }
      : { ...shared, createdAt: pub.createdAt };
  const { types, view: signingView } = signingEnvelope(publicPart);

  // 3. Compute objectId = EIP-712 digest of signingView
  const objectId = utils._TypedDataEncoder.hash(
    S2S_DOMAIN,
    types,
    signingView,
  );

  // 4. Sign the typed data. The EOA path signs the EIP-712 struct exactly as
  //    before; the Safe path signs the same digest through the Safe and records
  //    the Safe as the signer.
  let signature: string;
  let proof: S2SProof;
  if (safeSigner) {
    signature = await safeSigner.sign(objectId);
    proof = {
      type: 'eip712',
      signer: safeSigner.safe as `0x${string}`,
      signature: signature as `0x${string}`,
      scheme: 'erc1271',
    };
  } else {
    signature = await signer.signTypedData(
      S2S_DOMAIN as unknown as Record<string, unknown>,
      types,
      signingView,
    );
    proof = {
      type: 'eip712',
      signer: `0x${signer.getAddress().replace('0x', '')}` as `0x${string}`,
      signature: signature as `0x${string}`,
    };
  }

  // 5. Encrypt (or pass through). A v2 envelope stores the result in the
  //    per-key body map under the protocol key's name; a v1 envelope keeps its
  //    single `body` — its layout is frozen with the rest of it.
  const bodyContent = await encryptFn(bodyJson);
  const encryption = encryptFn !== noOpEncrypt;

  // 6. Already built publicPart above with the original arrays (not hashes)
  //    The EIP-712 signature commits the hash values;
  //    a verifier re-computes them from the arrays and checks the signature.

  if (pub.specVersion === '2') {
    return {
      public: publicPart,
      objectId,
      proof,
      encryption,
      bodies: { [S2S_BODIES_KEY]: bodyContent },
    } as AnyS2SContentItem;
  }

  return {
    public: publicPart,
    objectId,
    proof,
    encryption,
    body: bodyContent,
  } as AnyS2SContentItem;
}

/**
 * The label to store: a non-blank string, trimmed. Absent, null and blank are
 * all no label, so the field is not written at all — a caller handing over
 * `ParsedNote.label` (a `string | null`) cannot store a null that the reader's
 * schema would refuse, and a cosmetic unsigned field never invalidates a
 * signed manuscript.
 */
function labelField(value: unknown): { label?: string } {
  return typeof value === 'string' && value.trim() !== '' ? { label: value.trim() } : {};
}

/** Pass-through encrypt function — for non-encrypted content */
export function noOpEncrypt(plaintext: string): string {
  return plaintext;
}

// ============================================================================
// EIP-712 digest helper (deterministic, no signing)
// ============================================================================

export function computeObjectId(publicPart: S2SPublicContent | S2SPublicContentV2): string {
  const utils = ethersUtils();
  const { types, view } = signingEnvelope(publicPart);
  return utils._TypedDataEncoder.hash(
    S2S_DOMAIN,
    types,
    view,
  );
}

export { keccakOfJson } from './jcs';