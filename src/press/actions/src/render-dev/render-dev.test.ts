import { describe, it, expect, beforeAll } from 'vitest';
import { main } from './main';

// ============================================================================
// render-dev action tests — RFC B Option C.
//
// The dev action must render correctly from INJECTED inputs alone: no chain,
// no decrypt, no sign, no upload, no Lit.Actions.* call. These tests feed it
// plaintext bodies + local template/partial/helper sources and assert the
// output HTML.
// ============================================================================

const sectionTransform = `<!-- section class="aside">This is an aside<!-- /section -->`;
const sectionExpected = `<section class="aside">This is an aside</section>`;

const baseInput = {
  config: { templateCid: 'dev-only' },
  templateConfig: {
    reference: 'post',
    file: 'post',
    path: '/posts',
  },
  templateSource: `<!DOCTYPE html>
<html>
<body>
<article>
<h1>{{title}}</h1>
<div class="content">{{{content}}}</div>
<footer>{{> postfooter}}</footer>
</article>
</body>
</html>`,
  partialsSource: {
    postfooter: `<span>By {{author}}</span>`,
  },
  body: {
    id: 'dev-1',
    author: '0xAlice',
    locale: 'nl',
    parent: '',
    position: '',
    postType: 'post',
    creationDate: '2026-08-10',
    modifiedDate: '2026-08-10',
    tags: [],
    publication: 'test.s2s',
    encryption: false,
    title: 'Hello world',
    slug: 'hello-world',
    content: 'plain',
    custom: {},
  },
};

describe('render-dev: sections content transform', () => {
  it('transforms <!-- section class="aside">... into an HTML <section class="aside">', async () => {
    const res = await main({
      ...baseInput,
      body: { ...baseInput.body, content: sectionTransform },
    });
    expect(res.ok).toBe(true);
    expect(res.action).toBe('render-dev');
    const html = (res as any).html as string;
    expect(html).toContain(sectionExpected);
    expect(html).not.toContain('<!-- section');
  });
});

describe('render-dev: plaintext body (encryption:false) through unescape', () => {
  it('unescapes \\n and \\" in the raw content before the content transform', async () => {
    // The body content carries escaped newlines / quotes (as stored plaintext
    // would); the shared buildTemplateData unescapes them like production.
    const raw = 'line one \\nline two with \"quotes\"';
    const res = await main({
      ...baseInput,
      body: {
        ...baseInput.body,
        content: raw,
      },
      templateSource: `<!DOCTYPE html><html><body><pre>{{{content}}}</pre></body></html>`,
    });
    expect(res.ok).toBe(true);
    const html = (res as any).html as string;
    expect(html).toContain('line one \nline two with "quotes"');
  });

  it('rejects an encrypted body (dev render has no decrypt path)', async () => {
    const res = await main({
      ...baseInput,
      body: { ...baseInput.body, encryption: true as any },
    });
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/plaintext|encryption/i);
  });
});

describe('render-dev: collections', () => {
  it('runs the shared pure collection filter over injected allDeals[]', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'featured', filters: [{ featured: true }] }],
      },
      allDeals: [
        { id: 'a', title: 'Featured One', featured: true },
        { id: 'b', title: 'Plain', featured: false },
        { id: 'c', title: 'Featured Two', featured: true },
      ],
      templateSource: `<!DOCTYPE html><html><body>
{{#each collections.featured}}<li>{{title}}</li>{{/each}}
</body></html>`,
    });
    expect(res.ok).toBe(true);
    const html = (res as any).html as string;
    expect(html).toContain('<li>Featured One</li>');
    expect(html).toContain('<li>Featured Two</li>');
    expect(html).not.toContain('<li>Plain</li>');
  });

  it('uses pre-built injected collections directly', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'latest', filters: [] }],
      },
      collections: { latest: [{ id: 'x', title: 'Prebuilt' }] },
      templateSource: `<!DOCTYPE html><html><body>{{#each collections.latest}}{{title}}{{/each}}</body></html>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('Prebuilt');
  });

  it('renders in sorted order for sortBy "position" over injected allDeals[]', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'bypos', sortBy: 'position' }],
      },
      allDeals: [
        { id: 'a', title: 'Zebra', position: '3' },
        { id: 'b', title: 'Apple', position: '1' },
        { id: 'c', title: 'Mango', position: '2' },
      ],
      templateSource: `<ul>{{#each collections.bypos}}{{title}}|{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<ul>Apple|Mango|Zebra|</ul>');
  });

  it('renders newest-first for sortBy "creationDate" with sortDirection "desc"', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'bydate', sortBy: 'creationDate', sortDirection: 'desc' }],
      },
      allDeals: [
        { id: 'a', title: 'Old', creationDate: '2026-08-01' },
        { id: 'b', title: 'New', creationDate: '2026-08-03' },
        { id: 'c', title: 'Mid', creationDate: '2026-08-02' },
      ],
      templateSource: `<ul>{{#each collections.bydate}}{{title}}|{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<ul>New|Mid|Old|</ul>');
  });

  it('renders in default title-alphabetical order when sortBy is absent', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'byname' }],
      },
      allDeals: [
        { id: 'a', title: 'Zulu' },
        { id: 'b', title: 'Alpha' },
        { id: 'c', title: 'Mike' },
      ],
      templateSource: `<ul>{{#each collections.byname}}{{title}}|{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<ul>Alpha|Mike|Zulu|</ul>');
  });
  it('expands a collection bundle into its members before filtering', async () => {
    // The bundle is a box: its own tags do not match the collection filter, but
    // the members inside it do. The container itself must never be listed.
    const res = await main({
      ...baseInput,
      config: {
        ...baseInput.config,
        mapping: { templateConfig: [{ reference: 'post', path: '/{slug}/' }] },
      },
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'chapters', filters: [{ tags: 'chapters' }], sortBy: 'position' }],
      },
      allDeals: [
        {
          id: 'bundle-dev',
          mediaType: 'application/vnd.s2s.collection+json',
          postType: 'folder',
          title: 'Chapters',
          slug: 'chapters',
          tags: ['box'],
          collection: {
            slug: 'chapters',
            items: [
              {
                key: 'one',
                title: 'One',
                slug: 'one',
                content: 'c1',
                postType: 'post',
                tags: ['chapters'],
                position: 2,
              },
              {
                key: 'two',
                title: 'Two',
                slug: 'two',
                content: 'c2',
                postType: 'post',
                tags: ['chapters'],
                position: 1,
              },
            ],
          },
        },
        { id: 'plain', title: 'Plain', slug: 'plain', postType: 'post', tags: ['chapters'] },
      ],
      templateSource: `<ul>{{#each collections.chapters}}<li>{{title}}@{{path}}</li>{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    const html = (res as any).html as string;
    // Members in position order, each with its page path; the plain item follows
    // (missing position sorts last). The container is absent.
    expect(html).toContain('<ul><li>Two@/two/</li><li>One@/one/</li><li>Plain@/plain/</li></ul>');
    expect(html).not.toContain('Chapters@');
  });
});

describe('render-dev: the public label never reaches a page', () => {
  it('strips a label injected on the dev body', async () => {
    const res = await main({
      ...baseInput,
      body: { ...baseInput.body, label: 'Field notes' },
      templateSource: `<h1>{{label}}</h1>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<h1></h1>');
    expect((res as any).html).not.toContain('Field notes');
  });

  it('strips a label injected on a pre-built collection item', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'latest' }],
      },
      collections: { latest: [{ id: 'x', title: 'Prebuilt', label: 'Field notes' }] },
      templateSource: `<ul>{{#each collections.latest}}<li>{{label}}</li>{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<li></li>');
    expect((res as any).html).not.toContain('Field notes');
  });

  it('strips a label injected on an allDeals item', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'latest' }],
      },
      allDeals: [{ id: 'x', title: 'Deal', label: 'Field notes' }],
      templateSource: `<ul>{{#each collections.latest}}<li>{{label}}</li>{{/each}}</ul>`,
    });
    expect(res.ok).toBe(true);
    expect((res as any).html).toContain('<li></li>');
    expect((res as any).html).not.toContain('Field notes');
  });

  it('refuses a label filter over injected pre-built collections', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'latest', filters: [{ label: 'Field notes' }] }],
      },
      collections: { latest: [{ id: 'x', title: 'Prebuilt' }] },
      templateSource: `<ul>{{#each collections.latest}}<li>{{title}}</li>{{/each}}</ul>`,
    });
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/config: collection "latest" filters on "label"/);
  });

  it('refuses a label filter over injected allDeals', async () => {
    const res = await main({
      ...baseInput,
      templateConfig: {
        ...baseInput.templateConfig,
        collections: [{ slug: 'latest', filters: [{ label: 'Field notes' }] }],
      },
      allDeals: [{ id: 'x', title: 'Prebuilt' }],
      templateSource: `<ul>{{#each collections.latest}}<li>{{title}}</li>{{/each}}</ul>`,
    });
    expect(res.ok).toBe(false);
    expect((res as any).error).toMatch(/config: collection "latest" filters on "label"/);
  });
});

describe('render-dev: output shape', () => {
  it('returns ActionResult-shaped { ok, action, html, trace } with no CIDs/signature', async () => {
    const res = await main(baseInput);
    expect(res.ok).toBe(true);
    const r = res as any;
    expect(r.action).toBe('render-dev');
    expect(typeof r.html).toBe('string');
    expect(Array.isArray(r.trace)).toBe(true);
    expect(r.html).toContain('<h1>Hello world</h1>');
    expect(r.html).toContain('<span>By 0xAlice</span>'); // partial from injected partialsSource
    // no CIDs / signature / upload fields
    expect(r.data).toBeUndefined();
    expect(r.cid).toBeUndefined();
    expect(r.signature).toBeUndefined();
  });
});
