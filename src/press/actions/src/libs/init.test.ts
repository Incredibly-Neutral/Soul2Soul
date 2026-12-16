import { describe, it, expect } from 'vitest';
import { INIT_ID, isInitId, buildInitTemplateData } from './init';

describe('init helpers', () => {
  it('recognises init, null and undefined ids', () => {
    expect(INIT_ID).toBe('init');
    expect(isInitId('init')).toBe(true);
    expect(isInitId(null)).toBe(true);
    expect(isInitId(undefined)).toBe(true);
    expect(isInitId('0x' + '11'.repeat(32))).toBe(false);
    expect(isInitId('homeless')).toBe(false);
  });

  it('builds empty template data with every template collection slug as []', () => {
    const data = buildInitTemplateData(
      { gateway: 'https://ipfs.example' },
      {
        reference: 'home',
        file: 'home.hbs',
        path: '/',
        collections: [{ slug: 'posts' }, { slug: 'featured' }],
      },
      'test.soul2soul.eth',
    );

    expect(data.path).toBe('/');
    expect(data.id).toBe('');
    expect(data.author).toBe('');
    expect(data.locale).toBe('');
    expect(data.parent).toBe('');
    expect(data.position).toBe('');
    expect(data.postType).toBe('');
    expect(data.reference).toBe('');
    expect(data.creationDate).toBe('');
    expect(data.modifiedDate).toBe('');
    expect(data.title).toBe('');
    expect(data.slug).toBe('');
    expect(data.content).toBe('');
    expect(data.encrypted).toBe('');
    expect(data.tags).toEqual([]);
    expect(data.publications).toEqual([]);
    expect(data.custom).toEqual({});
    expect(data.attributes).toEqual({});
    expect(data.gateway).toBe('https://ipfs.example');
    expect(data.revoked).toBe(false);
    expect(data.collections).toEqual({ posts: [], featured: [] });
  });
});
