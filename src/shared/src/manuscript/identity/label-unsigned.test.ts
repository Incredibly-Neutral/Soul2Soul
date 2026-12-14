/**
 * The public, unsigned `label` on a v2 envelope.
 *
 * A label rides on the stored public part and is absent from S2S_TYPES_V2, so
 * it is not committed by the digest: the objectId is the same bytes with and
 * without one, and the item carries no author signature.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { utils } from 'ethers';

import { bodyForKey, S2S_TYPES_V2, type S2SContentBody } from '../types';
import { signingEnvelope } from './signing-view';
import { buildSignedContentItem, noOpEncrypt } from './sign-content';
import { s2sContentItemSchema } from '../../rendering/action-io';

beforeAll(() => {
  (globalThis as { ethers?: unknown }).ethers = { utils };
});

const AUTHOR = '0x' + '33'.repeat(20);

const BODY: S2SContentBody = { title: 'Field notes', slug: 'field-notes', content: '# Field notes' };

/** The v2 public input, with a label only when one is asked for. */
function pubV2(label?: string) {
  return {
    specVersion: '2' as const,
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '',
    publication: 'example.eth',
    locale: 'en',
    creationDate: 1700000000,
    modifiedDate: 1700000100,
    tags: ['a'],
    ...(label === undefined ? {} : { label }),
  };
}

describe('label is public but unsigned', () => {
  it('leaves objectId byte-identical', async () => {
    const bare = await buildSignedContentItem(pubV2(), BODY, noOpEncrypt, AUTHOR);
    const labelled = await buildSignedContentItem(
      pubV2('Field notes'),
      BODY,
      noOpEncrypt,
      AUTHOR,
    );

    expect(labelled.public.label).toBe('Field notes');
    expect('label' in bare.public).toBe(false);
    expect(labelled.objectId).toBe(bare.objectId);
    expect('proof' in labelled).toBe(false);
  });

  it('never reaches the signing view', async () => {
    const labelled = await buildSignedContentItem(
      pubV2('Field notes'),
      BODY,
      noOpEncrypt,
      AUTHOR,
    );

    const { types, view } = signingEnvelope(labelled.public);

    expect(types).toBe(S2S_TYPES_V2);
    expect('label' in view).toBe(false);
    expect(Object.keys(view)).not.toContain('label');
  });

  it('keeps the body readable with the label present', async () => {
    const labelled = await buildSignedContentItem(
      pubV2('Field notes'),
      BODY,
      noOpEncrypt,
      AUTHOR,
    );

    const body = bodyForKey(labelled) ?? '';
    expect(body).not.toBe('');
  });

  it('does not let a v1 envelope gain the field', async () => {
    // The type pins `label` to the v2 input; the cast exercises the runtime
    // guard, because a caller handing over an untyped object can still pass it.
    const v1Pub = {
      specVersion: '1',
      postType: 'post',
      mediaType: 'text/markdown',
      parent: '',
      position: '',
      publication: 'example.eth',
      locale: 'en',
      createdAt: 1700000000,
      tags: ['a'],
      label: 'Field notes',
    } as unknown as Parameters<typeof buildSignedContentItem>[0];

    const item = await buildSignedContentItem(v1Pub, BODY, noOpEncrypt, AUTHOR);

    expect(item.public.specVersion).toBe('1');
    expect('label' in item.public).toBe(false);
  });

  it('writes nothing for a null or blank label, so the item still parses', async () => {
    // `ParsedNote.label` is `string | null`: a writer handing it straight over must
    // not store a null the reader's schema refuses, because a cosmetic field may
    // never turn a signed manuscript into a `malformed-item`.
    for (const label of [null, '', '   ']) {
      const item = await buildSignedContentItem(
        { ...pubV2(), label: label as unknown as string },
        BODY,
        noOpEncrypt,
        AUTHOR,
      );

      expect('label' in item.public).toBe(false);
      expect(item.objectId).toBe(
        (await buildSignedContentItem(pubV2(), BODY, noOpEncrypt, AUTHOR)).objectId,
      );
      expect(s2sContentItemSchema.safeParse(item).success).toBe(true);
    }
  });

  it('trims the label it does write', async () => {
    const item = await buildSignedContentItem(
      pubV2('  Field notes  '),
      BODY,
      noOpEncrypt,
      AUTHOR,
    );

    expect(item.public.label).toBe('Field notes');
  });
});
