// ============================================================================
// s2s — Soul2Soul headless authoring CLI.
//
// Top-level dispatch: `s2s <group> <action> [flags]`.
// Groups: `author` (author identities + content actions), `drafts` (the drafts
// log on the author Safe), `publication` (publication lifecycle), and `config`
// (CLI settings — dispatched without a context build).
// Flags parse anywhere; `--json` switches stdout to a machine-readable JSON
// envelope (Neovim plugin contract). Human progress always goes to stderr.
//
// Parsing happens twice on purpose: a lenient pass finds the group and action
// (nothing else is known yet), then the resolved command's own flag spec drives
// a strict pass that rejects unknown flags. `--help` renders from that same spec.
// ============================================================================

import {
  commandHelp,
  flagBool,
  flagString,
  parseArgs,
  parseCommandArgs,
  type ParsedArgs,
} from './lib/args';
import { CliError, UsageError, ActionError, describeError } from './lib/errors';
import { loadEnvFiles } from './lib/env';
import { nodeVersionError } from './lib/node-version';
import { createOut, SCHEMA_VERSION } from './lib/out';
import type { CliOut } from './lib/out';
import type { CommandSpec } from './lib/command';
import { loadConfig } from './core/config';
import { buildContext } from './core/context';
import { prepareGateway } from './core/support';
import {
  TOP_LEVEL_CONTENT_VERBS,
  authorHelpEntries,
  findAuthorCommand,
  findAuthorStoreCommand,
  findDraftsCommand,
  findPublicationCommand,
  findPublicationStoreCommand,
  findSignerCommand,
  findTreeCommand,
  findTreeStoreCommand,
  draftsHelpEntries,
  publicationHelpEntries,
  resolveWorksAction,
  signerHelpEntries,
  treeHelpEntries,
  treeUnknownActionMessage,
  worksHelpEntries,
  worksUnknownActionMessage,
  worksRead,
} from './commands';
import { findConfigCommand, runConfigGroup } from './commands/config';
import { findSupportCommand, runSupportGroup } from './commands/support';
import { setup, setupHelp } from './commands/setup';

const VERSION = '0.1.3';

const TOP_HELP = `s2s — Soul2Soul headless authoring CLI (v${VERSION})

Usage:
  s2s <group> <action> [flags]
  s2s <verb> <note> [flags]
  s2s setup [flags]

Groups:
  author        Author identities + content actions (new/switch/list/rm, upload, publish)
  drafts        The drafts log on the author Safe (list what has been appended)
  works         The author's curated list of published works
  tree          The author tree: add notes to a branch collection, show the tree
  signer        Add or rotate a key on a Safe, list the queue, confirm a proposal
  publication   Create publications (alias: pub)
  config        Manage CLI settings (bring-your-own RPC, Kubo, keys)
  support       Ask for paymaster support and keep the gateway session (request/status/logout)

Commands:
  upload        Upload a note to IPFS and append it to the drafts log (no offer)
  offer         Upload a note and offer it on-chain (or anchor an existing CID with --cid)
  preview       Render the publication's current version with this note
  publish       Upload, offer, render and back up in one pass
  revoke        Retract a note on-chain and remove it from the site
  setup         Configure this machine: accept the provided defaults or paste your own keys

Global flags:
  --json                            emit the result as JSON on stdout (machine-readable)
  -h, --help                        show help for the current level
  --version                         print the CLI version
  -v, --manifest-version <version>  force the manifest document this run uses for every action CID

Run "s2s author --help", "s2s drafts --help", "s2s works --help", "s2s tree --help", "s2s signer --help" or "s2s publication --help" for the actions.`;

/** Set in `main`; the failure handler prints in the same mode the run chose. */
let jsonMode = false;

/** The fields `--help` needs from any command, context-free or not. */
interface HelpEntry {
  name: string;
  summary: string;
  params?: string;
}

function groupHelp(commands: readonly HelpEntry[], group: string, tagline: string): string {
  const labels = commands.map((c) => [c.name, c.params].filter(Boolean).join(' '));
  const width = Math.max(...labels.map((label) => label.length));
  const rows = commands
    .map((c, i) => `  ${(labels[i] ?? c.name).padEnd(width)}  ${c.summary}`)
    .join('\n');
  return `s2s ${group} — ${tagline}

Usage:
  s2s ${group} <action> [flags]

Actions:
${rows}

Run "s2s ${group} <action> --help" for details on an action.`;
}

const authorHelp = (): string =>
  groupHelp(authorHelpEntries, 'author', 'author identities and content actions');
const signerHelp = (): string =>
  groupHelp(signerHelpEntries, 'signer', 'a key as one owner of a Safe that already exists');
const publicationHelp = (): string =>
  groupHelp(publicationHelpEntries, 'publication', 'publication lifecycle');
const draftsHelp = (): string =>
  groupHelp(draftsHelpEntries, 'drafts', 'the drafts log on the author Safe');
const worksHelp = (): string =>
  groupHelp(worksHelpEntries, 'works', "the author's curated list of published works");
const treeHelp = (): string =>
  groupHelp(
    treeHelpEntries,
    'tree',
    'the author tree: upload notes into a branch collection, show the tree',
  );

/**
 * Resolve, describe and run one command that needs a `CliContext`. The two
 * callers differ in only two numbers: a group action is `s2s <group> <action>
 * …` (two tokens before the command's own) and a top-level verb is `s2s <verb>
 * …` (one), and `group` is empty for the bare form so its usage line omits the
 * group token.
 */
async function runContextCommand(
  out: CliOut,
  command: CommandSpec,
  argv: string[],
  options: { group: string; offset: number; wantHelp: boolean },
): Promise<number> {
  if (options.wantHelp) {
    const text = commandHelp(
      options.group,
      command.name,
      command.summary,
      command.flags,
      command.params,
      command.detail,
    );
    out.result({ help: text }, text);
    return 0;
  }

  const parsed = parseCommandArgs(argv, command.flags);
  const args: ParsedArgs = {
    flags: parsed.flags,
    positionals: parsed.positionals.slice(options.offset),
  };
  command.validate?.(args);
  await prepareGateway(out);
  const context = await buildContext(
    out,
    loadConfig(),
    flagString(parsed.flags, 'manifest-version'),
  );
  const code = await command.run(context, args);
  // A command that can finish with a partial result says so in its return: a
  // `drafts pull` that failed some rows still prints the rows, and the exit code
  // is how a script sees the difference.
  return typeof code === 'number' ? code : 0;
}

async function main(argv: string[]): Promise<number> {
  // Discovery pass — lenient, because the command that owns the flag spec has
  // not been identified yet. Anything it mis-reads is re-read strictly below.
  const discovery = parseArgs(argv);
  jsonMode = flagBool(discovery.flags, 'json');
  const out = createOut(jsonMode);
  const wantHelp = (['help', 'h', 'version'] as const).some((k) => flagBool(discovery.flags, k));

  // `pub` is the one group alias, and only the group token is normalised: argv
  // is never rewritten, so a publication name or a flag value that happens to
  // be `pub` reaches its command exactly as typed. `pub`, `pub --help`,
  // `pub list`, `pub manifest get`, `pub pending` and `pub accept` resolve as
  // `publication`, with every offset unchanged because the group token still
  // sits at positionals[0].
  const discoveredGroup = discovery.positionals[0];
  const group = discoveredGroup === 'pub' ? 'publication' : discoveredGroup;
  const action = discovery.positionals[1];

  // Top level: version or help or bare invocation.
  if (flagBool(discovery.flags, 'version') || (argv.length === 0 && !group)) {
    out.result(
      { name: 's2s', version: VERSION },
      `s2s v${VERSION} — Soul2Soul headless authoring CLI`,
    );
    return 0;
  }

  if (!group) {
    out.result({ help: TOP_HELP }, TOP_HELP);
    return 0;
  }

  // `config` is dispatched without building a context (no private key / RPC
  // needed) so the CLI can be configured before anything else is set up.
  if (group === 'config') {
    const configCommand = action ? findConfigCommand(action) : undefined;
    // An unknown action is reported by runConfigGroup with the list of actions,
    // so skip the strict pass rather than blaming the flags first.
    const parsed = configCommand
      ? parseCommandArgs(argv, configCommand.flags)
      : { flags: {}, positionals: [] };
    runConfigGroup(out, wantHelp, action, configCommand, {
      flags: parsed.flags,
      positionals: parsed.positionals.slice(2),
    });
    return 0;
  }

  // `support` is the session half of the same machine: request signs with the
  // stored author key and needs no context build.
  if (group === 'support') {
    const supportCommand = action ? findSupportCommand(action) : undefined;
    const parsed = supportCommand
      ? parseCommandArgs(argv, supportCommand.flags)
      : { flags: {}, positionals: [] };
    await runSupportGroup(out, wantHelp, action, supportCommand, {
      flags: parsed.flags,
      positionals: parsed.positionals.slice(2),
    });
    return 0;
  }

  // `setup` is a top-level command (not a member of `author`/`publication`) and
  // is dispatched before buildContext for the same reason `config` is: it is
  // how a machine gets configured in the first place.
  if (group === 'setup') {
    if (wantHelp) {
      const text = setupHelp();
      out.result({ help: text }, text);
      return 0;
    }
    const parsed = parseCommandArgs(argv, setup.flags);
    await setup.run(out, { flags: parsed.flags, positionals: parsed.positionals.slice(1) });
    return 0;
  }

  // Every remaining group talks to providers. `runContextCommand` and the
  // `signer` dispatch below install the gateway fetch guard just before the
  // first request, so store commands stay offline and help pages stay quiet.

  // `signer` is a group of store commands: adding or rotating a key on an
  // existing Safe, reading its queue and signing a hash need no context, no
  // bundler and no userOp. Dispatched before buildContext for the same reason
  // `author new` is: it files the key that every later command would otherwise
  // require.
  if (group === 'signer') {
    const help = signerHelp();
    if (!action) {
      out.result({ help }, help);
      return 0;
    }
    const signerCommand = findSignerCommand(action);
    if (!signerCommand) {
      throw new UsageError(`unknown signer action '${action}'`);
    }
    const text = commandHelp(
      'signer',
      signerCommand.name,
      signerCommand.summary,
      signerCommand.flags,
      signerCommand.params,
      signerCommand.detail,
    );
    if (wantHelp) {
      out.result({ help: text }, text);
      return 0;
    }
    const parsed = parseCommandArgs(argv, signerCommand.flags);
    await prepareGateway(out);
    await signerCommand.run(out, {
      flags: parsed.flags,
      positionals: parsed.positionals.slice(2),
    });
    return 0;
  }

  // `works` reads the author's own record, so the read runs without a context:
  // it needs a key, an RPC and the store, exactly like `author bio`. `append`
  // renders a note and is dispatched to the normal context path below.
  if (group === 'works') {
    const help = worksHelp();
    if (!action) {
      if (wantHelp) {
        out.result({ help }, help);
        return 0;
      }
      const parsed = parseCommandArgs(argv, worksRead.flags);
      await prepareGateway(out);
      await worksRead.run(out, { flags: parsed.flags, positionals: parsed.positionals.slice(1) });
      return 0;
    }
    const resolved = resolveWorksAction(action);
    if (!resolved) {
      throw new UsageError(worksUnknownActionMessage(action));
    }
    const command = resolved.command;
    const text = commandHelp(
      'works',
      command.name,
      command.summary,
      command.flags,
      command.params,
      command.detail,
    );
    if (wantHelp) {
      out.result({ help: text }, text);
      return 0;
    }
    if (resolved.kind === 'store') {
      const parsed = parseCommandArgs(argv, resolved.command.flags);
      // The old eager install covered this branch; works read and remove both
      // use routed RPC and a Safe write, so restore it for them.
      await prepareGateway(out);
      await resolved.command.run(out, {
        flags: parsed.flags,
        positionals: parsed.positionals.slice(2),
      });
      return 0;
    }
    return runContextCommand(out, resolved.command, argv, {
      group: 'works',
      offset: 2,
      wantHelp,
    });
  }

  // `tree show` reads the pointer record and resolves the tree through the IPFS
  // read path, so it needs no context build; `tree add` uploads and encrypts and
  // goes through runContextCommand. `s2s tree` with no action prints help.
  if (group === 'tree') {
    const help = treeHelp();
    if (!action) {
      out.result({ help }, help);
      return 0;
    }
    const resolved = (() => {
      const store = findTreeStoreCommand(action);
      if (store) return { kind: 'store' as const, command: store };
      const content = findTreeCommand(action);
      if (content) return { kind: 'content' as const, command: content };
      return undefined;
    })();
    if (!resolved) {
      throw new UsageError(treeUnknownActionMessage(action));
    }
    const command = resolved.command;
    const text = commandHelp(
      'tree',
      command.name,
      command.summary,
      command.flags,
      command.params,
      command.detail,
    );
    if (wantHelp) {
      out.result({ help: text }, text);
      return 0;
    }
    if (resolved.kind === 'store') {
      const parsed = parseCommandArgs(argv, resolved.command.flags);
      await prepareGateway(out);
      await resolved.command.run(out, {
        flags: parsed.flags,
        positionals: parsed.positionals.slice(2),
      });
      return 0;
    }
    return runContextCommand(out, resolved.command, argv, {
      group: 'tree',
      offset: 2,
      wantHelp,
    });
  }

  // The five content verbs answer without the `author` prefix. Exact names
  // only, so a typo falls through to the unknown-group error rather than being
  // prefix-matched. Both forms resolve to the same command and the same run
  // tail; the empty group only changes the usage line.
  if (group && TOP_LEVEL_CONTENT_VERBS.includes(group)) {
    const command = findAuthorCommand(group);
    if (!command) {
      throw new UsageError(`unknown command '${group}'`);
    }
    return runContextCommand(out, command, argv, { group: '', offset: 1, wantHelp });
  }

  if (group !== 'author' && group !== 'publication' && group !== 'drafts') {
    throw new UsageError(
      `unknown command group '${group}' — expected 'author', 'drafts', 'works', 'tree', 'signer', 'publication', 'config', 'support', or 'setup'`,
    );
  }

  const findCommand =
    group === 'author'
      ? findAuthorCommand
      : group === 'publication'
        ? findPublicationCommand
        : findDraftsCommand;
  const help =
    group === 'author' ? authorHelp() : group === 'publication' ? publicationHelp() : draftsHelp();

  if (!action) {
    out.result({ help }, help);
    return 0;
  }

  // The author-store actions (new / switch / list / rm) are dispatched before
  // buildContext, like `config`: they manage identities, so requiring one to
  // already be configured would be circular.
  if (group === 'author') {
    const storeCommand = findAuthorStoreCommand(action);
    if (storeCommand) {
      const text = commandHelp(
        'author',
        storeCommand.name,
        storeCommand.summary,
        storeCommand.flags,
        storeCommand.params,
        storeCommand.detail,
      );
      if (wantHelp) {
        out.result({ help: text }, text);
        return 0;
      }
      const parsed = parseCommandArgs(argv, storeCommand.flags);
      if (storeCommand.needsGateway) await prepareGateway(out);
      await storeCommand.run(out, {
        flags: parsed.flags,
        positionals: parsed.positionals.slice(2),
      });
      return 0;
    }
  }

  // The publication-store actions (list) are dispatched before buildContext,
  // like the author store: reading what was recorded needs no key, RPC or
  // bundler. `new` stays a content command and builds a context below.
  if (group === 'publication') {
    const storeCommand = findPublicationStoreCommand(action);
    if (storeCommand) {
      const text = commandHelp(
        'publication',
        storeCommand.name,
        storeCommand.summary,
        storeCommand.flags,
        storeCommand.params,
        storeCommand.detail,
      );
      if (wantHelp) {
        out.result({ help: text }, text);
        return 0;
      }
      const parsed = parseCommandArgs(argv, storeCommand.flags);
      if (storeCommand.needsGateway) await prepareGateway(out);
      await storeCommand.run(out, {
        flags: parsed.flags,
        positionals: parsed.positionals.slice(2),
      });
      return 0;
    }
  }

  const command = findCommand(action);
  if (!command) {
    throw new UsageError(`unknown ${group} action '${action}'`);
  }

  return runContextCommand(out, command, argv, { group, offset: 2, wantHelp });
}

/** One shape for every `--json` failure, so consumers read `code`, not prose. */
function failureEnvelope(err: unknown): string {
  if (err instanceof ActionError) {
    return JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      code: err.code,
      error: err.message,
      trace: err.trace,
    });
  }
  if (err instanceof CliError) {
    return JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ok: false,
      code: err.code,
      error: err.message,
    });
  }
  return JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    code: 'internal',
    error: describeError(err),
  });
}

// Name the runtime floor before any config, RPC or argv work. An unsupported
// node otherwise dies inside a dependency, and the message is the whole point.
const versionError = nodeVersionError(process.versions.node);
if (versionError) {
  if (process.argv.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok: false, code: 'error', error: versionError })}\n`,
    );
  } else {
    process.stderr.write(`error: ${versionError}\n`);
  }
  process.exit(1);
}

// Layer the env files before anything reads the environment: the user's own
// ~/.config/s2s/.env is the primary surface (end users have no repo .env), an
// optional cwd .env refines it, and the real environment beats both.
loadEnvFiles();

void main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    if (jsonMode) {
      process.stdout.write(`${failureEnvelope(err)}\n`);
    } else if (err instanceof ActionError) {
      // The action's own trace, not a re-worded summary: the failure point is
      // (almost always) the LAST line before the error, and the root-CID write
      // is the last step of the update action.
      process.stderr.write(`error: ${err.message}\n`);
      for (const line of err.trace) {
        process.stderr.write(`  ${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
      }
    } else if (err instanceof CliError) {
      process.stderr.write(`error: ${err.message}\n`);
    } else {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    }
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  });
