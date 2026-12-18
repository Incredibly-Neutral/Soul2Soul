---
label: manuscript
post_type: chapter
position: 3
slug: manuscript
publications:
  - about
modified_date: 2026-12-08T13:37:55
creation_date: 2026-10-30T13:31:31
genesis: "0x74ce6b548f5db9d8e49dab7781179145b99a84d218a5af94cfaef132891c2dad"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
cid: QmZddzH77agikpE3iromBd5R2i5TpaY9Fbij2Y9Cwzfq5u
encrypted: true
---
# The manuscript

In the white paper, the manuscript is what an author offers a publication and what the press turns into pages. The author authorizes it and encrypts it to the press's key, leaving a few details, such as its tags, public so a publication can sort what it is offered. A revision is a new authorized version, and every version is recorded. Since no one but the author can change it, a page that points back to its manuscript shows exactly what the author wrote. [White paper, section 2: The manuscript](https://polyphony.eth.link/manuscript)

In Soul2Soul, a manuscript is a JSON object with a public part, which anyone can read, and a body, which the author can encrypt. The author records the item's CID on chain, and the object is stored at its content address. The format is shared: every writing tool produces it, every publication reads it, and the renderer builds pages from it, so nothing about a manuscript depends on the tool that made it.

## Format: a JSON object

```ts
interface S2SContentItemV3 {
  public: S2SPublicContentV2; // readable by anyone
  objectId: string;           // EIP-712 digest of the public part
  encryption: boolean;        // true: each body in the map is ciphertext
  bodies: Record<string, string>; // key holder name → ciphertext, or the body's canonical JSON
}

interface S2SPublicContentV2 {
  specVersion: string;        // "2"; a v1 item carries a single createdAt instead
  author: string;             // 0x<author address>
  postType: string;           // post, page, or a custom type
  mediaType: string;          // how to read the body
  parent: string;             // "0" for a root
  position: string;           // for ordering
  publication: string;        // the publication's name
  locale: string;             // language
  creationDate: number;       // unix seconds, when the first version was recorded
  modifiedDate: number;       // unix seconds, when this version was recorded
  base?: string;              // the page's base slug, when the writer sets one
  tags: string[];             // digested as a keccak hash of the canonical list
  attributes?: Record<string, unknown>; // digested the same way, when present
  plaintextHash: string;      // keccak256 of the body's canonical JSON before encryption
  label?: string;             // a short public name; left out of the digest
}
```

An item is stored in one of three layouts. v1 carries the v1 envelope and a single `body`; v2 carries the v2 envelope and a single `body`; v3 carries the v2 envelope and the body map. The body map and the single body are told apart by which key is present, not by `specVersion`, because a v3 item keeps the v2 envelope. The envelope version is read from `specVersion`; a v2 item carries `creationDate` and `modifiedDate` where a v1 item carries `createdAt`. The older layouts stay readable, and a reader asks for the protocol's body by key holder rather than for a field.

## Public part and body: split by who needs to read them

The public part holds what a publication needs before it decrypts anything: who wrote the manuscript, for which publication, what kind of post it is, when it was born and when this version was recorded, and its tags. A publication can sort and filter what it has been offered without the press, and anyone can see what an author has authorized.

The body holds the title, the slug, the text and any custom fields. A folder becomes one manuscript, not one per file: its body also carries a collection document, the folder's slug and its ordered members, each with its own title, slug and text. Its media type marks it as a bundle, and the members carry no digest of their own, so one authorization covers the folder. The author decides per manuscript whether to encrypt it, with a boolean in the note's frontmatter. Encrypted, it can be decrypted only through the press, when a gate passes. The body is stored as a string, so encryption replaces that string and sets `encryption` to true, and the rest of the object is the same either way.

The body map keyed by key holder is v3 alone: a v1 or v2 item stores one bare `body`, which a reader takes as the protocol's entry. `s2s` is the press's key, and every item has a body under that name. The map leaves room for a publication with its own key to add its own ciphertext beside it, and nothing changes the digest when it does: `objectId` covers the public part and `plaintextHash`, never the body. Only the press's entry is written, so an item holds a single body.

A manuscript may also carry a label: a short name its author wrote, public and unsigned. The title is inside the body, so an encrypted manuscript has no public name, and a listing would show only a genesis id. The label is that name. It is left out of the digest types on purpose, so an item's objectId is the same bytes with a label and without one, and a blank or missing label writes no key at all. Anyone who relays the item can change the label, so no gate, index, cache key or identity depends on it. A rendered page never carries one: the author's drafts list and the publication's offer rows show the label, a collection filter that names it is refused, and when it is absent those lists show the genesis id instead.

## Authorship: the chain record

The EIP-712 type list defines the canonical fields, and `objectId` is their digest, so a version keeps a stable identity. Authorship comes from the publication's contract: `genesisAuthor` names the author on the first append, and each later `Entry.author` is checked against it. The author's append transaction is the authorisation, and a page names that author. The contract also records each appended version's `objectId`.

`plaintextHash` is inside the digest, the hash of the body's canonical JSON before encryption, so the digest commits to what the author wrote rather than to a ciphertext, and encryption can happen after the item is built. After decrypting, the renderer hashes the body again, and a body that doesn't match is not rendered. Tags are digested as a hash of their canonical list, and attributes the same way when present. The renderer reads the latest version's recorded `objectId` from the contract, which exposes only that latest id (there is no per-index getter), and refuses a fetched item whose `objectId` does not match it. An entry recorded before the contract kept object ids, or on a publication module not yet upgraded, has no recorded id and is read without that check. The old rule that a manuscript's only version must match the genesis is gone, because it refused a note created in one publication and later offered to another. A gateway that controls the bytes cannot pass off a forged body for a version whose objectId the contract records.

## Identity: the genesis id

A manuscript is identified by its genesis id: the `objectId` of its first version, the EIP-712 digest of that version's public part. It is computed on the author's machine before anything is uploaded, so a manuscript has an identity before it has a storage address, and that identity doesn't change when the storage does. The writing tool keeps it in the note's frontmatter.

## Versions: appended, never replaced

A revision is a new object with its own `objectId`, published under the same genesis id. It records a new `modifiedDate` and keeps the `creationDate` of the first version, so the pair dates the document, not the version, and the renderer exposes both to templates as `creationDate` and `modifiedDate`. Each version is stored at its own CID and recorded on the publication's contract as a CID, a timestamp and its `objectId`, appended to the manuscript's list of versions. Earlier versions stay at their CIDs and the list only grows, so a manuscript's history can be read but not rewritten. Versions recorded before the contract kept object ids carry none and stay unanchored until their next append. The renderer builds the page from the latest version.

## Roadmap

- **Revisions back to review.** Every revision returns the manuscript to pending: approved at once for an author the publication trusts, and waiting for review otherwise, while the last approved version stays on the site.
