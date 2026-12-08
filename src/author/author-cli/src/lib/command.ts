// ============================================================================
// Command contract — every `s2s <group> <action>` implements CommandSpec.
// The context is built once in cli.ts and handed to the resolved command.
//
// `flags` is the single declaration: cli.ts parses argv against it (strictly)
// and renders `--help` from it, so neither can drift from the other.
// `params` is the positional signature shown in the usage line (`<note>`).
// `detail` is an optional second line for `--help` only: the reason a command
// is shaped as it is, kept out of `summary` so the group listing stays one line
// per action.
// ============================================================================

import type { FlagSpecs, ParsedArgs } from './args';
import type { CliOut } from './out';
import type { CliContext } from '../core/context';

/** A command that finishes with a status: any number but zero fails. */
export type ResultRun = (ctx: CliContext, args: ParsedArgs) => Promise<number>;

/** A command that has nothing to say about the exit code. */
export type PlainRun = (ctx: CliContext, args: ParsedArgs) => Promise<void>;

export interface CommandSpec {
  name: string;
  summary: string;
  /** Positional signature for usage/help, e.g. `<note>`. Omit when there are none. */
  params?: string;
  /** A second `--help` line, for the reason behind the command's shape. */
  detail?: string;
  flags: FlagSpecs;
  /**
   * Optional pre-context check of the parsed flags and positionals. `cli.ts`
   * runs it after strict parsing and before `prepareGateway` / `buildContext`,
   * so a bad flag fails without spending a key, RPC or bundler on the run.
   */
  validate?: (args: ParsedArgs) => void;
  /**
   * The command's work. A `ResultRun` returns a number, which sets the process
   * exit code; the commands that can finish with a partial result (a pull that
   * failed some rows) use that, and the rest return nothing and exit 0.
   */
  run: ResultRun | PlainRun;
}

/**
 * A command that runs WITHOUT a `CliContext`: no private key, no RPC, no
 * bundler, no Lit. `cli.ts` dispatches these before `buildContext` (the same
 * contract the `config` group uses), which is what lets `author new` / `switch`
 * / `list` / `rm` work on a machine where nothing is configured yet.
 *
 * Same `flags` / `params` declaration as CommandSpec so strict parsing and
 * `--help` do not fork; only the `run` signature differs.
 */
export interface StoreCommandSpec {
  name: string;
  summary: string;
  /** Positional signature for usage/help, e.g. `<pet-name>`. */
  params?: string;
  /** A second `--help` line, for the reason behind the command's shape. */
  detail?: string;
  flags: FlagSpecs;
  /**
   * Set when the command reads or writes on chain through the routed provider
   * RPC. `cli.ts` refreshes the gateway session before dispatch; `author new`
   * leaves it unset because it requests support itself after the install, and
   * `switch` / `list` / `rm` stay offline.
   */
  needsGateway?: true;
  run(out: CliOut, args: ParsedArgs): Promise<void> | void;
}
