// ============================================================================
// Shared command helpers — argument validation + publication resolution.
// ============================================================================

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { COLLECTION_MANIFEST_FILENAME, parseMarkdownNote, S2S_ENS_SUFFIX } from '@s2s/soul2soul-shared';

import { flagString, type ParsedArgs } from '../lib/args';
import { UsageError } from '../lib/errors';
import type { RenderOutcome } from '../core/author';
import type { CliContext } from '../core/context';
import { readPublications } from '../core/publications';

/**
 * The publication name: the `--name` flag, or the publications store's single
 * row. Zero rows points at `publication new`; several rows names them, because
 * a command that acts on one publication must not guess which.
 */
export function targetName(args: ParsedArgs): string {
  const given = flagString(args.flags, 'name')?.trim();
  if (given) return given;

  const rows = Object.values(readPublications().publications);
  if (rows.length === 1) {
    const only = rows[0];
    if (only) return only.name;
  }
  if (rows.length === 0) {
    throw new UsageError(
      'no publications recorded — pass --name <ens> (or create one with `s2s publication new`)',
    );
  }
  throw new UsageError(
    `several publications recorded (${rows.map((row) => row.name).join(', ')}) — pass --name <ens>`,
  );
}

/**
 * Require a single `<note>` positional that points at an existing file.
 *
 * A directory is one collection manuscript: resolve it to its manifest. The
 * folder is the argument a person has open, and every command that takes a note
 * takes a folder too without knowing it.
 */
export function requireNotePath(args: ParsedArgs): string {
  const notePath = args.positionals[0];
  if (!notePath) {
    throw new UsageError('missing required argument: <note> (path to a markdown note)');
  }
  let target = notePath;
  if (existsSync(notePath) && statSync(notePath).isDirectory()) {
    target = join(notePath, COLLECTION_MANIFEST_FILENAME);
    if (!existsSync(target)) {
      throw new UsageError(`no ${COLLECTION_MANIFEST_FILENAME} in ${notePath}`);
    }
  }
  if (!existsSync(target)) {
    throw new UsageError(`note file not found: ${notePath}`);
  }
  return target;
}

/**
 * The first usable entry of the frontmatter `publications` key: a YAML
 * sequence of strings or a single string. Entries are trimmed and lowercased;
 * blanks and non-strings are skipped. A dot-free entry is a bare subdomain and
 * gains the s2s ENS suffix. An entry under `.soul2soul.eth` is kept only when
 * exactly one non-empty, dot-free, whitespace-free label precedes the suffix:
 * a deeper name would lose everything but its leftmost label in the ENS lookup.
 * A dot-free entry is likewise refused when it contains whitespace. Any other
 * dotted name is refused. This normalisation is CLI policy, not shared policy.
 */
function frontmatterPublication(value: unknown): string | undefined {
  const entries = Array.isArray(value) ? value : [value];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    const name = trimmed.toLowerCase();
    if (name.endsWith(S2S_ENS_SUFFIX)) {
      const label = name.slice(0, -S2S_ENS_SUFFIX.length);
      if (label !== '' && !label.includes('.') && !/\s/.test(label)) return name;
    } else if (!name.includes('.') && !/\s/.test(name)) {
      return name + S2S_ENS_SUFFIX;
    }
    throw new UsageError(
      `invalid publications entry "${trimmed}": use a bare subdomain or exactly one label under ${S2S_ENS_SUFFIX}`,
    );
  }
  return undefined;
}

/**
 * Resolve the target publication: explicit `--publication <ens>` flag wins,
 * otherwise the first `--s2s` publication tag in the note's frontmatter,
 * otherwise the first usable `publications` frontmatter entry.
 */
export async function resolvePublication(
  ctx: CliContext,
  args: ParsedArgs,
  notePath: string,
): Promise<string> {
  const fromFlag = flagString(args.flags, 'publication');
  if (fromFlag) return fromFlag;

  const parsed = await parseMarkdownNote(readFileSync(notePath, 'utf8'), basename(notePath));
  const fromTags = parsed.publications[0];
  if (fromTags) return fromTags;

  const fromFrontmatter = frontmatterPublication(parsed.frontmatter.publications);
  if (fromFrontmatter) return fromFrontmatter;

  throw new UsageError(
    'could not determine the publication: pass --publication <ens>, add a `--s2s` publication tag, or set `publications` in the note\'s frontmatter',
  );
}

/**
 * One human line for the root-CID write (the ENS `contenthash_wrapped` update).
 * Silent when the run did not render at all; explicit when the update action
 * reported success but left no write result in its trace, because that is the
 * state in which a publish looks fine while the site stays stale.
 */
export function rootTxLine(render: RenderOutcome | undefined): string {
  if (!render) return '';
  const tx = render.rootTx;
  if (!tx) return '  root tx     : (not reported — no write result in the update trace)';
  if (!tx.success) {
    return `  root tx     : FAILED ${tx.hash ?? '(no hash)'} — ${tx.error ?? 'unknown error'}`;
  }
  const where = tx.blockNumber != null ? ` block ${tx.blockNumber}` : '';
  const status = tx.status != null ? ` status ${tx.status}` : '';
  return `  root tx     : ${tx.hash ?? '(no hash)'}${where}${status}`;
}
