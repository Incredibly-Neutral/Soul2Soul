// ============================================================================
// Starter homepage render for `s2s publication new`.
//
// A freshly created publication has a config record but no site root until the
// press renders content id `init` in publish mode. That render is the same
// incremental publish path `publication publish` uses: `republishManuscript`
// signs the action proof, runs the press action, writes the new root
// `contenthash_wrapped`, and backs the root up through the CLI durability path.
//
// The publication Safe's owner shape decides the proof signer:
//   - author Safe owns the publication Safe (the default handover): sign as the
//     publication Safe, nested through the active author Safe;
//   - creating EOA owns the publication Safe (no extra owner): sign as the
//     publication Safe directly;
//   - neither, but the active author Safe is a whitelisted author: sign as the
//     author Safe directly;
//   - otherwise refuse with a clear error rather than skipping the homepage.
// ============================================================================

import { getAddress, type Address } from 'viem';

import { renderwithLitActions } from '@s2s/soul2soul-shared';

import { CliError, describeError } from '../lib/errors';
import {
  republishManuscript,
  scheduleRenderDurability,
  type RepublishOutcome,
  type RootTxOutcome,
} from './author';
import type { AuthorSafeState } from './author-safe';
import type { CliContext } from './context';
import { PublicationService } from './service';

/** The publication fields the starter-home render needs. */
export interface StarterHomePublication {
  name: string;
  safe: string;
  owners: { l1: string[]; l2: string[] };
}

export interface StarterHomeSeams {
  openService: (ctx: CliContext, publication: string) => Promise<PublicationService>;
  render: typeof renderwithLitActions;
  backup: typeof scheduleRenderDurability;
}

export const defaultStarterHomeSeams: StarterHomeSeams = {
  openService: (ctx, publication) =>
    PublicationService.init(
      {
        l1: ctx.l1,
        l2: ctx.l2,
        l2Runner: ctx.l2Runner,
        ensRegistry: ctx.ensRegistry,
        ipfs: ctx.ipfs,
      },
      publication,
    ),
  render: renderwithLitActions,
  backup: scheduleRenderDurability,
};

/** The identity the press proof names, and the owner it nests through when any. */
export interface StarterHomeSigner {
  authorSafe: Address;
  nestedOwner?: Address;
  via: 'publication-eoa' | 'publication-nested' | 'author-whitelisted';
}

/** Pick the identity and nested owner that may render the starter homepage. */
export async function selectStarterHomeSigner(
  service: Pick<PublicationService, 'authorListing'>,
  publication: StarterHomePublication,
  author: AuthorSafeState,
): Promise<StarterHomeSigner> {
  const publicationSafe = getAddress(publication.safe);
  const owners = new Set(publication.owners.l2.map((owner) => owner.toLowerCase()));

  if (owners.has(author.address.toLowerCase())) {
    return {
      authorSafe: publicationSafe,
      nestedOwner: author.address,
      via: 'publication-nested',
    };
  }
  if (owners.has(author.eoa.toLowerCase())) {
    return { authorSafe: publicationSafe, via: 'publication-eoa' };
  }

  let listed: boolean;
  try {
    listed = (await service.authorListing(author.address)).listed;
  } catch (err) {
    throw new CliError(
      `cannot choose a signer for the starter homepage of ${publication.name}: ` +
        `could not check whether author Safe ${author.address} is a whitelisted author ` +
        `(${describeError(err)})`,
      1,
      'starter_home_signer',
    );
  }
  if (listed) {
    return { authorSafe: author.address, via: 'author-whitelisted' };
  }

  const currentOwners =
    publication.owners.l2.length > 0 ? publication.owners.l2.join(', ') : 'none';
  throw new CliError(
    `cannot render the starter homepage of ${publication.name}: publication Safe ` +
      `${publication.safe} is owned by [${currentOwners}], not by the signing key ` +
      `${author.eoa} or the active author Safe ${author.address}, and ${author.address} ` +
      'is not a whitelisted author of the publication',
    1,
    'starter_home_signer',
  );
}

/** Refuse the starter-home path unless the root-CID write landed on-chain. */
function requireRootWrite(rootTx: RootTxOutcome | undefined): void {
  if (rootTx?.success === true) return;
  if (!rootTx) {
    throw new CliError(
      'the render trace carries no root-CID write result, so the starter homepage has no on-chain site root',
      1,
      'starter_home_failed',
    );
  }
  const where = rootTx.hash ? ` (tx ${rootTx.hash})` : '';
  const why =
    rootTx.error ??
    (rootTx.status !== undefined ? `receipt status ${String(rootTx.status)}` : 'unknown error');
  throw new CliError(`the root-CID write failed${where}: ${why}`, 1, 'starter_home_failed');
}

/**
 * Render the new publication's starter homepage with content id `init` in
 * publish mode. The root-CID write must succeed before the CLI durability
 * backup runs.
 */
export async function renderStarterHome(
  ctx: CliContext,
  publication: StarterHomePublication,
  author: AuthorSafeState,
  overrides: Partial<StarterHomeSeams> = {},
): Promise<RepublishOutcome> {
  const seams: StarterHomeSeams = { ...defaultStarterHomeSeams, ...overrides };
  const service = await seams.openService(ctx, publication.name);
  const signer = await selectStarterHomeSigner(service, publication, author);
  const renderSeams = {
    render: seams.render,
    onRendered: (
      renderCtx: CliContext,
      renderService: PublicationService,
      envelope: Parameters<typeof scheduleRenderDurability>[2],
      _authorSafe: Address,
      rootTx: RootTxOutcome | undefined,
    ) => {
      requireRootWrite(rootTx);
      seams.backup(renderCtx, renderService, envelope, author.address);
    },
  };

  return signer.nestedOwner === undefined
    ? republishManuscript(
        ctx,
        service,
        publication.name,
        ['init'],
        signer.authorSafe,
        renderSeams,
      )
    : republishManuscript(
        ctx,
        service,
        publication.name,
        ['init'],
        signer.authorSafe,
        renderSeams,
        signer.nestedOwner,
      );
}
