// ============================================================================
// `s2s publication new` answers — the two questions asked when the flags are
// absent, the pre-context flag check, and the usage error that replaces the
// question off a terminal.
//
// The resolvers run with a fake `ask`, so the tests see the exact question
// text and the answers the command would receive. The real prompt module is
// not involved; this suite drives the resolvers directly.
// ============================================================================

import { describe, expect, it } from 'vitest';

import { UsageError } from '../src/lib/errors';
import {
  ABORTED,
  MISSING_REPO,
  STARTER_BRANCH,
  STARTER_REPO,
  repoBranch,
  resolveBranchAnswer,
  resolveRepoAnswer,
  validateRepoFlag,
} from '../src/lib/publication-prompt';
import { newPublication } from '../src/commands/new';

// Literal on purpose: changing STARTER_REPO must break this test, because the
// suggestion is documented behaviour a user types against.
const REPO_QUESTION = '  dev repository [https://github.com/Joera/website-starter]: ';
const RETRY_QUESTION =
  '  not a GitHub repository — dev repository [https://github.com/Joera/website-starter]: ';

interface Asked {
  question: string;
  answer: string | undefined;
}

function scripted(answers: Array<string | undefined>): {
  ask: (question: string) => Promise<string | undefined>;
  asked: Asked[];
} {
  const asked: Asked[] = [];
  return {
    asked,
    ask: (question: string) => {
      const answer = answers.shift();
      asked.push({ question, answer });
      return Promise.resolve(answer);
    },
  };
}

describe('resolveRepoAnswer', () => {
  it('normalizes the flag without asking', async () => {
    const { ask, asked } = scripted([]);
    const resolved = await resolveRepoAnswer({ flag: 'acme/site', ask, interactive: true });
    expect(resolved).toEqual({ repo: 'https://github.com/acme/site' });
    expect(asked).toEqual([]);
  });

  it('stores the same canonical repo for every flag form and an answer', async () => {
    const { ask } = scripted(['acme/site']);
    const fromAnswer = await resolveRepoAnswer({ ask, interactive: true });
    for (const flag of ['acme/site', 'acme/site/', 'GitHub.com/acme/site']) {
      expect(await resolveRepoAnswer({ flag, ask, interactive: true })).toEqual(fromAnswer);
    }
    expect(fromAnswer).toEqual({ repo: 'https://github.com/acme/site' });
  });

  it('strips a .git suffix and accepts a scp remote', async () => {
    for (const input of [
      'acme/site.git',
      'https://github.com/acme/site.git',
      'git@github.com:acme/site.git',
    ]) {
      const { ask } = scripted([input]);
      expect(await resolveRepoAnswer({ flag: input, ask, interactive: true })).toEqual({
        repo: 'https://github.com/acme/site',
      });
      expect(await resolveRepoAnswer({ ask, interactive: true })).toEqual({
        repo: 'https://github.com/acme/site',
      });
    }
  });

  it('rejects a bare owner containing @ or :', async () => {
    const { ask } = scripted([]);
    for (const flag of ['acme@evil/site', 'acme:evil/site']) {
      await expect(resolveRepoAnswer({ flag, ask, interactive: true })).rejects.toThrow(
        `invalid --repo '${flag}'`,
      );
    }
  });

  it('rejects a flag that does not parse as a repository', async () => {
    const { ask, asked } = scripted([]);
    await expect(
      resolveRepoAnswer({ flag: 'not a repo', ask, interactive: true }),
    ).rejects.toThrow("invalid --repo 'not a repo': expected <owner/repo>");
    expect(asked).toEqual([]);
  });

  it('normalizes a bare owner/repo answer to a github.com URL', async () => {
    const { ask, asked } = scripted(['acme/site']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    expect(resolved).toEqual({ repo: 'https://github.com/acme/site' });
    expect(asked.map((entry) => entry.question)).toEqual([REPO_QUESTION]);
  });

  it('accepts the github.com host in any case and a trailing slash', async () => {
    for (const answer of [
      'GitHub.com/Joera/website-starter',
      'https://GitHub.com/Joera/website-starter/',
    ]) {
      const { ask } = scripted([answer]);
      expect(await resolveRepoAnswer({ ask, interactive: true })).toEqual({ repo: STARTER_REPO });
    }
  });

  it('accepts a bare starter without falling back to main', async () => {
    const { ask } = scripted(['joera/website-starter']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    expect(resolved).toEqual({ repo: 'https://github.com/joera/website-starter' });
    expect(repoBranch(resolved.repo)).toBe(STARTER_BRANCH);
  });

  it('re-asks with the reason after an answer that does not parse', async () => {
    const { ask, asked } = scripted(['not a repo', 'github.com/acme/site']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    expect(resolved).toEqual({ repo: 'https://github.com/acme/site' });
    expect(asked.map((entry) => entry.question)).toEqual([REPO_QUESTION, RETRY_QUESTION]);
  });

  it('raises its own usage error after three bad answers', async () => {
    const { ask, asked } = scripted(['nope', 'still nope', 'nope again']);
    await expect(resolveRepoAnswer({ ask, interactive: true })).rejects.toThrow(
      'no usable dev repository given (three answers did not parse)',
    );
    expect(asked).toHaveLength(3);
  });

  it('takes the starter on a blank answer', async () => {
    const { ask, asked } = scripted(['   ']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    expect(resolved).toEqual({ repo: STARTER_REPO });
    expect(asked.map((entry) => entry.question)).toEqual([REPO_QUESTION]);
  });

  it('treats ctrl-c or a closed stream as an abort, not as enter', async () => {
    const { ask } = scripted([undefined]);
    const failure = await resolveRepoAnswer({ ask, interactive: true }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toBe(ABORTED);
  });

  it('raises the missing-flag usage error with no TTY, without asking', async () => {
    const { ask, asked } = scripted(['acme/site']);
    await expect(resolveRepoAnswer({ ask, interactive: false })).rejects.toThrow(MISSING_REPO);
    expect(asked).toEqual([]);
  });
});

describe('validateRepoFlag', () => {
  it('accepts a bare repo and a github URL', () => {
    expect(() => validateRepoFlag('acme/site')).not.toThrow();
    expect(() => validateRepoFlag('https://github.com/acme/site/tree/dev')).not.toThrow();
  });

  it('is wired before the command builds a context', () => {
    expect(() =>
      newPublication.validate?.({ flags: { repo: 'not a repo' }, positionals: ['name'] }),
    ).toThrow("invalid --repo 'not a repo': expected <owner/repo>");
    expect(() =>
      newPublication.validate?.({ flags: { repo: 'acme/site' }, positionals: ['name'] }),
    ).not.toThrow();
  });
});

describe('resolveBranchAnswer', () => {
  it('returns the flag without asking', async () => {
    const { ask, asked } = scripted([]);
    const branch = await resolveBranchAnswer(
      { repo: 'https://github.com/acme/site' },
      { flag: 'release', ask, interactive: true },
    );
    expect(branch).toBe('release');
    expect(asked).toEqual([]);
  });

  it('asks after the repo, showing the branch embedded in the repo string', async () => {
    const { ask, asked } = scripted(['github.com/acme/site/tree/dev', '']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    const branch = await resolveBranchAnswer(resolved, { ask, interactive: true });
    expect(asked.map((entry) => entry.question)).toEqual([
      REPO_QUESTION,
      '  render branch [dev]: ',
    ]);
    expect(branch).toBe('dev');
  });

  it('stores the repo without the tree suffix and carries the parsed branch', async () => {
    const { ask } = scripted(['github.com/acme/site/tree/dev']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    expect(resolved).toEqual({ repo: 'https://github.com/acme/site', branch: 'dev' });
    const { ask: askBranch } = scripted(['release']);
    expect(await resolveBranchAnswer(resolved, { ask: askBranch, interactive: true })).toBe(
      'release',
    );
  });

  it('suggests demo for the starter repo and keeps it on enter', async () => {
    const { ask, asked } = scripted(['', '']);
    const resolved = await resolveRepoAnswer({ ask, interactive: true });
    const branch = await resolveBranchAnswer(resolved, { ask, interactive: true });
    expect(asked.map((entry) => entry.question)).toEqual([
      REPO_QUESTION,
      '  render branch [demo]: ',
    ]);
    expect(branch).toBe(STARTER_BRANCH);
  });

  it('keeps the default on a blank answer, else main', async () => {
    const { ask } = scripted(['']);
    expect(
      await resolveBranchAnswer({ repo: 'https://github.com/acme/site' }, { ask, interactive: true }),
    ).toBe('main');
    expect(repoBranch('github.com/acme/site/tree/next')).toBe('next');
  });

  it('takes a typed branch over the default', async () => {
    const { ask } = scripted(['release']);
    expect(
      await resolveBranchAnswer({ repo: 'https://github.com/acme/site' }, { ask, interactive: true }),
    ).toBe('release');
  });

  it('treats an aborted branch answer as an abort too', async () => {
    const { ask } = scripted([undefined]);
    await expect(
      resolveBranchAnswer({ repo: 'https://github.com/acme/site' }, { ask, interactive: true }),
    ).rejects.toThrow(ABORTED);
  });

  it('resolves the same default with no TTY as the question would show', async () => {
    const { ask, asked } = scripted(['release']);
    expect(
      await resolveBranchAnswer({ repo: STARTER_REPO }, { ask, interactive: false }),
    ).toBe(STARTER_BRANCH);
    expect(
      await resolveBranchAnswer(
        { repo: 'https://github.com/acme/site' },
        { ask, interactive: false },
      ),
    ).toBe('main');
    expect(
      await resolveBranchAnswer(
        { repo: 'https://github.com/acme/site', branch: 'dev' },
        { ask, interactive: false },
      ),
    ).toBe('dev');
    expect(asked).toEqual([]);
  });
});
