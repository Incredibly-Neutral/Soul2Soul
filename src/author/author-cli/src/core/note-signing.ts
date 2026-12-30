// ============================================================================
// The values one upload digests for a parsed note: the public metadata and the
// body.
//
// Split out of `author.ts` so the tree module can build content items without
// importing the author write path (which imports the offer-tree hook).
// ============================================================================

import {
  COLLECTION_MEDIA_TYPE,
  type ParsedNote,
  type PublicInputV2,
  type S2SCollectionDocument,
  type S2SContentBody,
} from '@s2s/soul2soul-shared';

/** What the uploader signs for one parsed note: the public metadata and the body. */
export interface NoteSigningInputs {
  pub: PublicInputV2;
  body: S2SContentBody;
}

/**
 * The values one upload digests for a parsed note.
 *
 * Pure and exported so a test can run the write path's own mapping instead of
 * a copy of it: `drafts fetch` rebuilds a note from a stored item, and the only
 * check that the rebuild is faithful is that this function turns the rebuilt
 * note back into the item it came from.
 *
 * `modifiedDate` is this upload's time by construction, and `attributes` are
 * never recorded by this CLI; everything else comes off the note.
 */
export function noteSigningInputs(
  parsed: ParsedNote,
  options: { subdomain: string; creationDate: number; modifiedDate: number },
  extra: { collection?: S2SCollectionDocument } = {},
): NoteSigningInputs {
  const custom = { ...parsed.custom };
  // `publications` is addressing metadata consumed by resolvePublication, not
  // template data. Keep it out of the body for the same reason `label`
  // stays out: it would change the objectId of any note that carries it.
  delete custom.publications;
  if (parsed.summary !== undefined) custom.summary = parsed.summary;

  return {
    pub: {
      specVersion: '2',
      postType: parsed.postType,
      mediaType: extra.collection ? COLLECTION_MEDIA_TYPE : 'text/markdown',
      parent: String(parsed.parent),
      position: String(parsed.position),
      publication: options.subdomain,
      locale: parsed.locale,
      creationDate: options.creationDate,
      modifiedDate: options.modifiedDate,
      base: parsed.slug,
      tags: parsed.tags,
      attributes: undefined,
      // Public but unsigned: it rides on the stored public part, never the body,
      // so a label does not move the objectId. `null` is no label, and the
      // builder writes nothing for it.
      label: parsed.label ?? undefined,
    },
    body: {
      title: parsed.title,
      slug: parsed.slug,
      content: parsed.content,
      custom,
      ...(extra.collection ? { collection: extra.collection } : {}),
    },
  };
}
