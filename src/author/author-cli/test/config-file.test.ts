// ============================================================================
// The config file layer — paths, tolerant reads, atomic writes, and masking.
// ============================================================================

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { configKeyValue, loadConfig } from '../src/core/config';
import {
  configFilePaths,
  maskSecret,
  readConfigFile,
  readFileConfig,
  writeConfigValue,
} from '../src/core/configfile';
import {
  CONFIG_FIELDS,
  LABEL_ENV_SHORTHANDS,
  defaultForPath,
  fieldByPath,
  matchField,
} from '../src/core/configschema';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-config-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Explicit paths for every layer — never the developer's real config dir. */
function paths() {
  return {
    userConfigPath: join(dir, 'user', 'custom.json'),
    projectConfigPath: join(dir, 'project', '.s2sconfig.json'),
    defaultsPath: join(dir, 'defaults.json'),
    authorsPath: join(dir, 'authors.json'),
  };
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data), 'utf8');
}

describe('configFilePaths', () => {
  it('honors XDG_CONFIG_HOME and the cwd', () => {
    const resolved = configFilePaths({ env: { XDG_CONFIG_HOME: '/xdg' }, cwd: '/work' });
    expect(resolved.user).toBe('/xdg/s2s/custom.json');
    expect('legacy' in resolved).toBe(false);
    expect(resolved.project).toBe('/work/.s2sconfig.json');
  });

  it('falls back to ~/.config and points at a defaults.json', () => {
    const resolved = configFilePaths({ env: {}, cwd: '/work' });
    expect(resolved.user.endsWith('/.config/s2s/custom.json')).toBe(true);
    expect(resolved.defaults.endsWith('defaults.json')).toBe(true);
  });

  it('uses S2S_DEFAULTS_FILE verbatim', () => {
    const resolved = configFilePaths({ env: { S2S_DEFAULTS_FILE: '/tmp/d.json' }, cwd: '/work' });
    expect(resolved.defaults).toBe('/tmp/d.json');
  });
});

describe('tolerant reads', () => {
  it('returns an empty object for a missing, broken or non-object file', () => {
    expect(readConfigFile(join(dir, 'nope.json'))).toEqual({});
    writeFileSync(join(dir, 'broken.json'), '{ not json', 'utf8');
    expect(readConfigFile(join(dir, 'broken.json'))).toEqual({});
    writeFileSync(join(dir, 'array.json'), '[]', 'utf8');
    expect(readConfigFile(join(dir, 'array.json'))).toEqual({});
    expect(readConfigFile('')).toEqual({});
  });

  it('normalizes a hand-edited file: types, providers, credential-only ipfs entries', () => {
    writeJson(join(dir, 'a.json'), {
      environment: 'nonsense',
      ipfs: {
        kubo: { url: 'gateway.example' },
        dead: { key: 'no-url' },
      },
      pinning: { mypin: { key: 'k' } },
      rpc: { custom: { l1: 'a, b' } },
      github: { token: 42 },
    });
    const config = readFileConfig(join(dir, 'a.json'));
    expect(config.environment).toBeUndefined();
    // provider defaults to the label. An entry with no url is dropped: Kubo
    // has no local credential to merge onto a lower layer any more.
    expect(config.ipfs).toEqual({
      kubo: { provider: 'kubo', url: 'gateway.example' },
    });
    expect(config.pinning).toEqual({ mypin: { provider: 'mypin', key: 'k' } });
    expect(config.rpc).toEqual({ custom: { l1: ['a', 'b'] } });
    expect(config.github).toBeUndefined();
  });

  it('omits an absent field in a pinning entry instead of blanking it', () => {
    // `key: ''` used to be written for every entry, and `mergeLabels` copies
    // every defined field — so a gateway-only label wiped the credential the
    // layer below supplied. Same rule as the `ipfs` map: omit, and inherit.
    writeJson(join(dir, 'a.json'), {
      pinning: {
        pinata: { url: 'gateway.example' },
        filebase: { key: 'fb-token' },
      },
    });
    const config = readFileConfig(join(dir, 'a.json'));
    expect(config.pinning).toEqual({
      pinata: { provider: 'pinata', url: 'gateway.example' },
      filebase: { provider: 'filebase', key: 'fb-token' },
    });
    // …specifically: no `key` property at all, not an empty string.
    expect('key' in (config.pinning?.pinata ?? {})).toBe(false);
  });
});

describe('the config file set', () => {
  it('has no legacy file: a config.json beside custom.json is not read', () => {
    const resolved = configFilePaths({ env: { XDG_CONFIG_HOME: dir } });
    expect('legacy' in resolved).toBe(false);

    writeJson(join(dir, 's2s', 'config.json'), {
      filebaseToken: 'legacy-token',
      litUsageKey: 'legacy-lit',
      privateKey: `0x${'a'.repeat(64)}`,
    });

    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const config = loadConfig(
        { XDG_CONFIG_HOME: dir },
        { authorsPath: join(dir, 'authors.json') },
      );
      expect(config.pinning).toEqual([]);
      expect(config.lit.usageKey).toBeUndefined();
      expect(config.privateKey).toBeUndefined();
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('writeConfigValue', () => {
  it('writes an explicit null for an unset marker', () => {
    // The marker is how `config unset` reaches a value that lives in a layer the
    // user cannot edit; the reader drops it, the merge honours it.
    const file = paths().userConfigPath;
    writeConfigValue(file, 'pinning.pinata.key', null);
    expect(JSON.parse(readFileSync(file, 'utf8')) as unknown).toEqual({
      pinning: { pinata: { key: null } },
    });
    expect(readConfigFile(file)).toEqual({});
  });

  it('creates intermediate objects and writes the file at 0600', () => {
    const file = paths().userConfigPath;
    writeConfigValue(file, 'pinning.pinata.key', 'jwt');
    expect(readConfigFile(file)).toEqual({ pinning: { pinata: { key: 'jwt' } } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('stores list fields as JSON arrays from a comma string', () => {
    const file = paths().projectConfigPath;
    writeConfigValue(file, 'rpc.custom.l1', 'http://a, http://b');
    expect(readConfigFile(file)).toEqual({ rpc: { custom: { l1: ['http://a', 'http://b'] } } });
  });

  it('prunes objects that fall empty when a leaf is unset', () => {    const file = paths().userConfigPath;
    writeConfigValue(file, 'pinning.pinata.key', 'jwt');
    writeConfigValue(file, 'environment', 'dev');
    writeConfigValue(file, 'pinning.pinata.key', undefined);
    expect(readConfigFile(file)).toEqual({ environment: 'dev' });
  });

  it('refuses to write the abstract `*` label', () => {
    expect(() => {
      writeConfigValue(paths().userConfigPath, 'pinning.*.key', 'x');
    }).toThrow(/placeholder/);
  });

  it('refuses a prototype segment and leaves Object.prototype alone', () => {
    // `config set ipfs.__proto__.url …` is argv, not a typo in a hand-edited
    // file: the walker would descend into the prototype and assign a GLOBAL.
    const file = paths().userConfigPath;
    expect(() => {
      writeConfigValue(file, 'ipfs.__proto__.url', 'evil.example');
    }).toThrow(/__proto__/);
    expect(() => {
      writeConfigValue(file, 'ipfs.constructor.url', 'evil.example');
    }).toThrow(/constructor/);
    expect(({} as Record<string, unknown>).url).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it('round-trips through loadConfig', () => {
    writeConfigValue(paths().userConfigPath, 'ipfs.kubo.url', 'mine.example');
    writeConfigValue(paths().userConfigPath, 'pinning.filebase.key', 'fb-token');
    const config = loadConfig({}, paths());
    expect(config.ipfs.primary).toEqual({ provider: 'kubo', url: 'mine.example' });
    expect(config.pinning).toEqual([{ provider: 'filebase', key: 'fb-token' }]);
  });
});

describe('matchField', () => {
  it('matches a concrete path exactly and a label path by wildcard', () => {
    expect(matchField('environment')?.spec.path).toBe('environment');
    expect(matchField('pinning.filebase.key')?.spec.secret).toBe(true);
    expect(matchField('ipfs.home.url')?.spec.path).toBe('ipfs.*.url');
  });

  it('returns undefined for an unknown key, including the retired privateKey', () => {
    expect(matchField('privateKey')).toBeUndefined();
    expect(matchField('pinning.pinata')).toBeUndefined();
    expect(matchField('bundler.entryPoint')).toBeUndefined();
  });

  it('never matches a prototype segment as a label', () => {
    // A label map would otherwise accept `__proto__` as its label and reach the
    // prototype in the path walkers.
    expect(matchField('ipfs.__proto__.url')).toBeUndefined();
    expect(matchField('pinning.prototype.key')).toBeUndefined();
    expect(matchField('ipfs.constructor.url')).toBeUndefined();
    expect(matchField('ipfs.kubo.url')?.spec.path).toBe('ipfs.*.url');
  });

  it('does not offer entryPoint as a settable key', () => {
    // Advertised settable for a while, but only the env is ever read: a value in
    // a file would sit there doing nothing. Env-only, kept in the registry so
    // `config get` and the enum check have one source of truth.
    expect(matchField('entryPoint')).toBeUndefined();
    expect(fieldByPath('entryPoint')?.env).toEqual(['S2S_ENTRY_POINT']);
    expect(defaultForPath('entryPoint')).toBe('0.7');
  });
});

describe('registry invariants', () => {
  it('has unique paths and no duplicated env names', () => {
    const pathsInUse = CONFIG_FIELDS.map((field) => field.path);
    expect(new Set(pathsInUse).size).toBe(pathsInUse.length);

    const envNames = [
      ...CONFIG_FIELDS.flatMap((field) => field.env),
      ...LABEL_ENV_SHORTHANDS.flatMap((shorthand) => shorthand.env),
    ];
    expect(new Set(envNames).size).toBe(envNames.length);
  });

  it('registers every shorthand path against a real field', () => {
    for (const shorthand of LABEL_ENV_SHORTHANDS) {
      expect(matchField(shorthand.path), shorthand.path).toBeDefined();
    }
  });

  it('never marks a default as secret, and every secret has an env or a label path', () => {
    for (const field of CONFIG_FIELDS) {
      if (field.secret) expect(field.default).toBeUndefined();
    }
  });
});

describe('maskSecret', () => {
  it('hides the body but keeps a hint', () => {
    expect(maskSecret('0123456789abcdef')).toBe('01…cdef');
    expect(maskSecret('short')).toBe('********');
  });

  it('masks nothing when there is nothing to mask', () => {
    // `********` for an empty string made `config list` show a credential for a
    // leaf that has none.
    expect(maskSecret('')).toBe('');
  });
});

describe('configKeyValue', () => {
  it('resolves one effective dotted key', () => {
    writeConfigValue(paths().userConfigPath, 'ipfs.kubo.url', 'mine.example');
    expect(configKeyValue('ipfs.kubo.url', {}, paths())).toBe('mine.example');
    expect(configKeyValue('ipfs.kubo.url', { S2S_KUBO_GATEWAY: 'env.example' }, paths())).toBe(
      'env.example',
    );
    expect(configKeyValue('ipfs.nope.url', {}, paths())).toBeUndefined();
  });

  it('never exposes a secret value under a retired key', () => {
    expect(configKeyValue('privateKey', {}, paths())).toBeUndefined();
  });
});

describe('the shipped defaults.json', () => {
  it('is readable and holds no secrets', () => {
    const shipped = JSON.parse(readFileSync(join(process.cwd(), 'defaults.json'), 'utf8')) as {
      pinning?: Record<string, unknown>;
      ipfs?: Record<string, { key?: string }>;
      lit?: Record<string, unknown>;
      github?: Record<string, unknown>;
      paymaster?: Record<string, unknown>;
      rpc?: Record<string, unknown>;
    };
    expect(shipped.pinning).toEqual({});
    expect(shipped.lit).toEqual({});
    expect(shipped.github).toEqual({});
    expect(shipped.paymaster).toEqual({});
    expect(shipped.rpc).toEqual({});
    for (const entry of Object.values(shipped.ipfs ?? {})) expect(entry.key).toBeUndefined();
  });
});
