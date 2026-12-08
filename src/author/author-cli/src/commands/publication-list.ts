// ============================================================================
// s2s publication list — what `publication new` recorded, and where it lives.
//
// Offline: the rows come from the publications store, so this runs with no
// private key, no RPC and no bundler. Dispatched before `buildContext`, like
// `author list`.
//
// `--name` narrows to one publication, accepting the full ENS name or the
// label alone. A name that is not recorded is a usage error, not an empty
// answer: a script that asked for one row must be able to tell "there" from
// "not there".
// ============================================================================

import { flagString } from '../lib/args';
import type { StoreCommandSpec } from '../lib/command';
import { UsageError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import {
  findPublication,
  publicationsFilePath,
  readPublications,
  type PublicationRecord,
} from '../core/publications';

/** One row as the human form prints it: everything a reader needs to find it. */
function rowLine(record: PublicationRecord): string {
  const owners =
    record.owners.l2.length === 0 ? '(none)' : record.owners.l2.join(', ');
  return [
    record.name,
    `safe ${record.safe}`,
    `modules ${record.recordsModule}, ${record.publicationModule}`,
    `repo ${record.repo} branch ${record.branch || '(default)'}`,
    `owners L2 ${owners}`,
  ].join('  ');
}

export const publicationList: StoreCommandSpec = {
  name: 'list',
  summary: 'Recorded publications and where they live.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'show one recorded publication (full ENS name or its label)',
    },
  },
  run(out: CliOut, args) {
    const store = readPublications();
    const wanted = flagString(args.flags, 'name');

    if (wanted !== undefined && wanted.trim().length > 0) {
      const record = findPublication(store, wanted.trim());
      if (!record) {
        throw new UsageError(`no recorded publication '${wanted}'`);
      }
      out.result({ action: 'publication.list', publications: [record] }, rowLine(record));
      return;
    }

    const rows = Object.values(store.publications);
    if (rows.length === 0) {
      out.result(
        { action: 'publication.list', publications: [] },
        `no publications recorded\nstore: ${publicationsFilePath()}`,
      );
      return;
    }

    out.result({ action: 'publication.list', publications: rows }, rows.map(rowLine).join('\n'));
  },
};
