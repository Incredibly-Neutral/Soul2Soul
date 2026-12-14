/**
 * The public manuscript label never reaches a render.
 *
 * `S2SPublicContentV2.label` is public but UNSIGNED: absent from the EIP-712
 * struct, so an item's objectId and signature are the same bytes with it and
 * without it. It is a short name for the author's drafts list and the
 * publication's offer rows, which read it from their own records. A rendered
 * body carries no `label`, decrypted or encrypted, and a collection filter
 * naming it is a config error (ADR-003).
 *
 * The stored item, its parsing schema and both row readers are untouched: the
 * label is still written, and reading it back needs only the stored public part.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { Wallet, TypedDataEncoder, keccak256, recoverAddress, toUtf8Bytes } from 'ethers';

import { toBody, type Entry } from '../libs/module.factory';
import { buildTemplateData, filterCollection, mergeDecrypted } from './data.ctrlr';
import { renderHTMLFromSource } from '../renderer/html.ctrlr';
import { inspectItemIntegrity } from '../libs/item-integrity';
import { emptyArchive, parseArchive, reconcile, serialize } from '../libs/archive.factory';
import { jcs } from '@s2s/soul2soul-shared/lit-actions';
import { buildSigningView, buildSigningViewV2 } from '../../../../shared/dist/manuscript/identity/signing-view';
import {
  S2S_DOMAIN,
  S2S_TYPES,
  S2S_TYPES_V2,
  type Address,
} from '../../../../shared/dist/manuscript/types';

beforeAll(() => {
  vi.stubGlobal('ethers', {
    utils: {
      _TypedDataEncoder: { hash: TypedDataEncoder.hash },
      recoverAddress,
      keccak256,
      toUtf8Bytes,
    },
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const AUTHOR = new Wallet('0x' + '31'.repeat(32));
const GENESIS = '0x' + 'cd'.repeat(32);
const entry: Entry = { genesis: GENESIS, author: AUTHOR.address, cid: 'bafyitem', timestamp: 1234 };

const bodyJson = jcs({ title: 'Inside the ciphertext', slug: 'secret', content: 'Hi', custom: {} });
const plaintextHash = keccak256(toUtf8Bytes(bodyJson));

/** The digested public block, optionally carrying the label. */
const publicV2 = (label?: string) => ({
  specVersion: '2',
  author: AUTHOR.address as Address,
  postType: 'post',
  mediaType: 'text/markdown',
  parent: '',
  position: '0',
  publication: 'pub',
  locale: 'en',
  base: '',
  tags: [],
  attributes: {},
  creationDate: 1600000000,
  modifiedDate: 1700000100,
  plaintextHash,
  ...(label !== undefined ? { label } : {}),
});

/** A v1 public part: one `createdAt`, no label field — plus a stray one when asked. */
const publicV1 = (label?: string) => ({
  specVersion: '1',
  author: AUTHOR.address as Address,
  postType: 'post',
  mediaType: 'text/markdown',
  parent: '',
  position: '0',
  publication: 'pub',
  locale: 'en',
  createdAt: 1600000000,
  base: '',
  tags: [],
  attributes: {},
  plaintextHash,
  ...(label !== undefined ? { label } : {}),
});

/** Sign the envelope. The label is NOT in the view, so it cannot change this. */
const envelope = (pub: ReturnType<typeof publicV2>) => {
  const digest = TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES_V2 as never,
    buildSigningViewV2(pub as never),
  );
  return { objectId: digest };
};

const encryptedItem = (label?: string) => {
  const pub = publicV2(label);
  return { public: pub, ...envelope(pub), encryption: true, bodies: { s2s: bodyJson } };
};

const plaintextItem = (label?: string) => {
  const pub = publicV2(label);
  return { public: pub, ...envelope(pub), encryption: false, bodies: { s2s: bodyJson } };
};

const v1ItemWithStrayLabel = (label: string) => {
  const pub = publicV1(label);
  const digest = TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES as never,
    buildSigningView(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    encryption: false,
    bodies: { s2s: bodyJson },
  };
};

describe('the stored item keeps the label', () => {
  it('still carries public.label, so the drafts and offer rows can read it', () => {
    expect((encryptedItem('Field notes').public as { label?: string }).label).toBe('Field notes');
  });

  it('does not change objectId — the label is unsigned', () => {
    const withLabel = encryptedItem('Field notes');
    const without = encryptedItem();

    expect(withLabel.objectId).toBe(without.objectId);
    expect(inspectItemIntegrity(withLabel, AUTHOR.address)).toMatchObject({
      level: 'unverifiable',
      code: 'encrypted',
    });
  });
});

describe('toBody — a rendered body has no label', () => {
  it('emits no label key for a v2 item that carries one', () => {
    const body = toBody(entry, encryptedItem('Field notes'));

    expect(body.label).toBeUndefined();
    expect('label' in body).toBe(false);
  });

  it('emits no label from a stray v1 public part', () => {
    const body = toBody(entry, v1ItemWithStrayLabel('Stray') as never);

    expect('label' in body).toBe(false);
  });

  it('emits no label for a plaintext item either', () => {
    const body = toBody(entry, plaintextItem('Field notes'));

    expect('label' in body).toBe(false);
    expect(body.title).toBe('Inside the ciphertext');
  });
});

describe('buildTemplateData — {{label}} renders empty', () => {
  it('strips a label a hand-built body carries', () => {
    const templateData = buildTemplateData(
      { ...toBody(entry, encryptedItem('Field notes')), label: 'Field notes' },
      { file: 'post', path: '/posts' } as never,
    );

    expect('label' in templateData).toBe(false);
    expect(renderHTMLFromSource('<h1>{{label}}</h1>', {}, templateData)).toContain('<h1></h1>');
  });
});

describe('mergeDecrypted — decryption never introduces a label', () => {
  it('keeps no label from a hand-built encrypted body', () => {
    const encrypted = { ...toBody(entry, encryptedItem('Field notes')), label: 'Field notes' };
    const merged = mergeDecrypted(encrypted as never, {
      title: 'Inside the ciphertext',
      slug: 'secret',
      content: 'Hi',
      custom: {},
    });

    expect('label' in merged).toBe(false);
    expect(merged.title).toBe('Inside the ciphertext');
  });

  it('ignores a label the decrypted object claims', () => {
    const merged = mergeDecrypted(toBody(entry, encryptedItem()) as never, {
      title: 'Inside the ciphertext',
      slug: 'secret',
      content: 'Hi',
      custom: {},
      label: 'From the ciphertext',
    });

    expect('label' in merged).toBe(false);
  });
});

describe('a collection filter naming the label fails loudly', () => {
  it('throws the config error instead of dropping every item', () => {
    expect(() =>
      filterCollection([toBody(entry, plaintextItem('Field notes'))], {
        slug: 'posts',
        filters: [{ label: 'Field notes' }],
      }),
    ).toThrow(/config: collection "posts" filters on "label"/);
  });

  it('throws even when there are no items to drop', () => {
    expect(() =>
      filterCollection([], { slug: 'posts', filters: [{ label: 'Field notes' }] }),
    ).toThrow(/config:/);
  });
});

describe('the archive — the item round-trips with its label, the body without', () => {
  it('stores the label and serves a body that has none', () => {
    const archive = parseArchive(
      serialize({
        ...emptyArchive(),
        items: { [GENESIS]: { cid: entry.cid, item: encryptedItem('Field notes') } },
      }),
    );
    expect(
      (archive.items[GENESIS].item as { public?: { label?: string } }).public?.label,
    ).toBe('Field notes');

    const { fresh, needsFetch, integrityIssues } = reconcile([entry], archive);
    expect(needsFetch).toHaveLength(0);
    expect(integrityIssues).toHaveLength(0);
    expect('label' in fresh.get(GENESIS)).toBe(false);
  });
});
