/**
 * update/verify.ts provenance gate — canonicalisation selection.
 *
 * One scheme only: every page is signed under JCS-RFC8785 and carries
 * `proof.canonicalization = "JCS-RFC8785"`. A page without the marker is
 * refused, so a signature always covers the body, the author and the hashes.
 *
 * IPFS is replaced with a local HTTP stub for /api/v0/cat; no network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as ethers from 'ethers5';
import type { S2SContentInfo, S2SManifest } from '@s2s/soul2soul-shared/lit-actions';
import { identityOfText, pageIdentityOf, verifyPathAvailable, verifyProvenance } from './verify';
import { addAndSignMetadata } from '../render/metadata';

// verify.ts reads the Lit-runtime-injected global `ethers`.
(globalThis as unknown as { ethers: unknown }).ethers = ethers;

const PRIV = ethers.utils.keccak256(ethers.utils.toUtf8Bytes('s2s-verify-test-key'));
const PKP = ethers.utils.computeAddress(new ethers.utils.SigningKey(PRIV).publicKey);
(globalThis as unknown as { Lit: unknown }).Lit = {
  Actions: { getPrivateKey: async () => PRIV },
};

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><title>t</title></head><body><h1>Hi</h1></body></html>`;

function jsonLdOf(html: string): Record<string, any> {
  const match = /<script type="application\/ld\+json">\s*([\s\S]*?)<\/script>/i.exec(html);
  if (!match) throw new Error('no JSON-LD found');
  return JSON.parse(match[1]) as Record<string, any>;
}

/** Rewrite the JSON-LD block in place (the block lives outside the hashed <html>). */
function rewriteJsonLd(html: string, mutate: (schema: Record<string, any>) => void): string {
  return html.replace(
    /(<script type="application\/ld\+json">\s*)([\s\S]*?)(\s*<\/script>)/i,
    (_all, open: string, body: string, close: string) => {
      const schema = JSON.parse(body) as Record<string, any>;
      mutate(schema);
      return open + JSON.stringify(schema, null, 2) + close;
    },
  );
}

/** Remove the marker from a rendered page, leaving a pre-JCS-shaped proof. */
function stripMarker(html: string): string {
  return rewriteJsonLd(html, (schema) => {
    delete schema.proof.canonicalization;
  });
}

// ── Local IPFS stub ─────────────────────────────────────────────────────────

const pages = new Map<string, string>();
let server: http.Server;
let gateway: string;

/** MFS tree for the path gate (files/read). */
const mfs = new Map<string, string>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/v0/files/read') {
      const body = mfs.get(url.searchParams.get('arg') ?? '');
      if (body === undefined) {
        res.statusCode = 500;
        res.end('no such path');
        return;
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(body);
      return;
    }
    if (url.pathname === '/api/v0/cat') {
      const body = pages.get(url.searchParams.get('arg') ?? '');
      if (body === undefined) {
        res.statusCode = 500;
        res.end('no such cid');
        return;
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(body);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  gateway = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let cidCounter = 0;
function publish(html: string): string {
  const cid = `bafyverifyfixture${String(++cidCounter).padStart(8, '0')}`;
  pages.set(cid, html);
  return cid;
}

const PROTOCOL_INFO = {
  version: '1.0.0',
  pkp: PKP,
  litActions: { render: 'ipfs://bafkreirenderaction' },
} as unknown as S2SManifest;

const contentInfo = (overrides: Partial<S2SContentInfo> = {}): S2SContentInfo => ({
  author: {
    address: '0x1111111111111111111111111111111111111111',
    createdAt: '2025-01-02T03:04:05.000Z',
  },
  publisher: {
    address: '0x2222222222222222222222222222222222222222',
    url: 'https://example.org',
  },
  contentCid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
  plaintextHash: '0x' + 'ab'.repeat(32),
  mediaType: 'text/markdown',
  specVersion: '1',
  ...overrides,
});

async function renderPage(info: S2SContentInfo): Promise<string> {
  return addAndSignMetadata('0x' + '77'.repeat(32), PAGE, PROTOCOL_INFO, info);
}

// ── The marker is required — there is no fallback ───────────────────────────

describe('pages without the JCS marker', () => {
  it('verifyProvenance refuses a marker-less page and says to re-render it', async () => {
    const markerless = stripMarker(await renderPage(contentInfo()));
    expect(jsonLdOf(markerless).proof).not.toHaveProperty('canonicalization');
    await expect(
      verifyProvenance(publish(markerless), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/without proof\.canonicalization = "JCS-RFC8785".*Re-render/s);
  });

  it('a marker-less page at an occupied unagreed path opens no hole: the incoming page is refused first', async () => {
    const DEST = '/pub/legacy/page/index.html';
    mfs.set(DEST, stripMarker(await renderPage(contentInfo())));

    // The destination is read for its genesis only; nothing else about it is
    // trusted, and no signature on it is reused.
    expect(identityOfText(mfs.get(DEST)!)).toMatchObject({
      identifier: '0x' + '77'.repeat(32),
      canonicalization: null,
    });

    // The graft attempt is itself marker-less. verifyProvenance refuses it
    // before verifyPathAvailable is asked, so the occupied path is no carrier.
    const graft = stripMarker(
      await renderPage(
        contentInfo({
          author: {
            address: '0x9999999999999999999999999999999999999999',
            createdAt: '2025-01-02T03:04:05.000Z',
          },
        }),
      ),
    );
    await expect(
      verifyProvenance(publish(graft), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/without proof\.canonicalization/);
  });
});

// ── Fresh JCS pages ─────────────────────────────────────────────────────────

describe('JCS pages — render → verify round-trip', () => {
  it('accepts a freshly rendered page', async () => {
    const html = await renderPage(contentInfo());
    expect(jsonLdOf(html).sdContent).toBeDefined();
    await expect(
      verifyProvenance(publish(html), '0x' + '77'.repeat(32), PKP, gateway),
    ).resolves.toMatchObject({ signed: true });
  });

  it('rejects a nested-only tamper (sdContent.identifier)', async () => {
    const html = await renderPage(contentInfo());
    const tampered = rewriteJsonLd(html, (schema) => {
      schema.sdContent.identifier = '0x' + 'ff'.repeat(32);
    });
    await expect(
      verifyProvenance(publish(tampered), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/Provenance sig mismatch/);
  });

  it('rejects a nested-only tamper (author.dateCreated)', async () => {
    const html = await renderPage(contentInfo());
    const tampered = rewriteJsonLd(html, (schema) => {
      schema.author.dateCreated = '2030-12-31T23:59:59.000Z';
    });
    await expect(
      verifyProvenance(publish(tampered), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/Provenance sig mismatch/);
  });

  it('rejects a grafted author.proof (the page carries no author signature)', async () => {
    const html = await renderPage(contentInfo());
    const tampered = rewriteJsonLd(html, (schema) => {
      schema.author.proof = {
        type: 'eip712',
        objectId: '0x' + 'de'.repeat(32),
        signer: '0x9999999999999999999999999999999999999999',
        signature: '0xdeadbeef',
      };
    });
    await expect(
      verifyProvenance(publish(tampered), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/Provenance sig mismatch/);
  });

  it('accepts a freshly rendered page with no <html> tag', async () => {
    // The signed region and the verified region must be the same bytes even
    // when the whole document is the region (the block is prepended there).
    const html = await addAndSignMetadata(
      '0x' + '77'.repeat(32),
      '<div>fragment</div>',
      PROTOCOL_INFO,
      contentInfo(),
    );
    await expect(
      verifyProvenance(publish(html), '0x' + '77'.repeat(32), PKP, gateway),
    ).resolves.toMatchObject({ signed: true });
  });

  it('accepts a freshly rendered page with a doctype but no <html> tag', async () => {
    const html = await addAndSignMetadata(
      '0x' + '77'.repeat(32),
      '<!DOCTYPE html><body>fragment</body>',
      PROTOCOL_INFO,
      contentInfo(),
    );
    expect(jsonLdOf(html)).toHaveProperty('proof');
    await expect(
      verifyProvenance(publish(html), '0x' + '77'.repeat(32), PKP, gateway),
    ).resolves.toMatchObject({ signed: true });
  });

  it('accepts a page rendered with an undefined optional field', async () => {
    // JCS throws on undefined and the renderer's catch-all would have emitted
    // NO JSON-LD, which the update gate can never accept — so the page would be
    // un-updatable forever. Asserting verification closes that loop.
    const html = await addAndSignMetadata(
      '0x' + '77'.repeat(32),
      PAGE,
      PROTOCOL_INFO,
      contentInfo({
        isBasedOn: {
          genesis: '0x' + '44'.repeat(32),
          timestamp: '2025-01-01T00:00:00.000Z',
        } as unknown as S2SContentInfo['isBasedOn'],
      }),
    );
    await expect(
      verifyProvenance(publish(html), '0x' + '77'.repeat(32), PKP, gateway),
    ).resolves.toMatchObject({ signed: true });
  });

  it('still enforces the html sha256 and genesis gates', async () => {
    const html = await renderPage(contentInfo());
    const cid = publish(html);
    await expect(verifyProvenance(cid, '0x' + '99'.repeat(32), PKP, gateway)).rejects.toThrow(
      /Genesis mismatch/,
    );

    const htmlTampered = html.replace('<h1>Hi</h1>', '<h1>Tampered</h1>');
    await expect(
      verifyProvenance(publish(htmlTampered), '0x' + '77'.repeat(32), PKP, gateway),
    ).rejects.toThrow(/Provenance sig mismatch|Sha256 mismatch/);
  });
});

// ── Path gate — a page is read for its genesis only ─────────────────────────

describe('verifyPathAvailable — ordinary overwrite rules', () => {
  const DEST = '/pub/some/page/index.html';
  const PUB_MODULE = '0x' + '11'.repeat(20);

  it('allows an ordinary JCS re-render of the same content item', async () => {
    const html = await renderPage(contentInfo());
    mfs.set(DEST, html);
    await expect(
      verifyPathAvailable(
        gateway,
        DEST,
        '0x' + '77'.repeat(32),
        PUB_MODULE,
        [],
        pageIdentityOf(jsonLdOf(html)),
      ),
    ).resolves.toBeUndefined();
  });
});

// ── Page identity — the address is read, not the term ───────────────────────

describe('pageIdentityOf — reads the address whichever term carries it', () => {
  const AUTHOR_SAFE = `0x${'11'.repeat(20)}`;

  it('reads the address out of the CAIP-10 account id a page rendered today carries', () => {
    const identity = pageIdentityOf({
      author: {
        '@type': 'Person',
        identifier: {
          '@type': 'PropertyValue',
          propertyID: 'CAIP-10',
          name: 'Safe smart account',
          value: `eip155:8453:${AUTHOR_SAFE}`,
        },
      },
    });
    expect(identity.authorDid).toBe(AUTHOR_SAFE);
  });

  it('keeps the case a CAIP-10 account id carries', () => {
    const checksummed = `0x${'AbCdEf012345678901234567890123456789012'}${'3'}`;
    const identity = pageIdentityOf({
      author: {
        '@type': 'Person',
        identifier: {
          '@type': 'PropertyValue',
          propertyID: 'CAIP-10',
          name: 'Safe smart account',
          value: `eip155:8453:${checksummed}`,
        },
      },
    });
    expect(identity.authorDid).toBe(checksummed);
  });

  it('selects the PropertyValue that holds an address, never a sibling holding something else', () => {
    const identity = pageIdentityOf({
      author: {
        '@type': 'Person',
        identifier: [
          { '@type': 'PropertyValue', propertyID: 'other', value: 'not-an-address' },
          {
            '@type': 'PropertyValue',
            propertyID: 'CAIP-10',
            name: 'Safe smart account',
            value: `eip155:8453:${AUTHOR_SAFE}`,
          },
        ],
      },
    });
    expect(identity.authorDid).toBe(AUTHOR_SAFE);
  });
});
