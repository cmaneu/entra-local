import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../../src/config/defaults.js';
import { ConfigError, loadConfig } from '../../src/config/loadConfig.js';
import { TMP_DIR } from '../helpers/constants.js';

const created: string[] = [];
afterEach(() => {
  for (const f of created.splice(0)) rmSync(f, { force: true });
});

function write(name: string, content: unknown): string {
  mkdirSync(TMP_DIR, { recursive: true });
  const path = join(TMP_DIR, `${randomUUID()}.${name}`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  created.push(path);
  return path;
}

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.does-not-exist.json`),
    ...overrides,
  };
}

const TENANT = '22222222-2222-2222-2222-222222222222';
const U1 = 'aaaaaaaa-1111-0000-0000-000000000001';

const validDir = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  users: [{ id: U1, userPrincipalName: 'a@x.dev', displayName: 'A' }],
  ...extra,
});

describe('loadConfig - SEED_FILE', () => {
  it('leaves seedFile and directory unset by default', () => {
    const config = loadConfig(env());
    expect(config.seedFile).toBeUndefined();
    expect(config.directory).toBeUndefined();
  });

  it('loads and resolves the file from SEED_FILE', () => {
    const path = write('directory.json', validDir());
    const config = loadConfig(env({ SEED_FILE: path }));
    expect(config.seedFile).toBe(resolve(path));
    expect(config.directory?.users.map((u) => u.id)).toEqual([U1]);
    expect(config.tenantId).toBe(DEFAULTS.tenantId);
  });

  it('reads seedFile from the JSON config file (env wins)', () => {
    const fromFile = write('a.json', validDir());
    const fromEnv = write('b.json', validDir({ users: [] }));
    const cfgPath = write('config.json', { seedFile: fromFile });
    expect(loadConfig(env({ CONFIG_FILE: cfgPath })).directory?.users).toHaveLength(1);
    expect(
      loadConfig(env({ CONFIG_FILE: cfgPath, SEED_FILE: fromEnv })).directory?.users,
    ).toHaveLength(0);
  });

  it('treats an empty SEED_FILE as unset', () => {
    expect(loadConfig(env({ SEED_FILE: '' })).directory).toBeUndefined();
  });

  it('fails with a ConfigError naming SEED_FILE and the JSON path of each problem', () => {
    const path = write(
      'bad.json',
      validDir({
        users: [{ id: U1, userPrincipalName: 'a', displayName: 'A', nope: true }],
        apps: [{ appId: 'xx', displayName: 'a' }],
      }),
    );
    try {
      loadConfig(env({ SEED_FILE: path }));
      throw new Error('expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const keys = (err as ConfigError).issues.map((i) => i.key);
      expect(keys).toContain('SEED_FILE:users[0]');
      expect(keys).toContain('SEED_FILE:apps[0].appId');
      expect((err as ConfigError).message).toContain('SEED_FILE:apps[0].appId');
    }
  });

  it('fails on a missing or non-JSON file', () => {
    expect(() => loadConfig(env({ SEED_FILE: join(TMP_DIR, 'missing-dir.json') }))).toThrow(
      ConfigError,
    );
    expect(() => loadConfig(env({ SEED_FILE: write('x.json', '{ nope') }))).toThrow(/invalid JSON/);
  });

  it('uses tenant.id when TENANT_ID and config tenantId are unset', () => {
    const path = write('t.json', validDir({ tenant: { id: TENANT } }));
    const config = loadConfig(env({ SEED_FILE: path }));
    expect(config.tenantId).toBe(TENANT);
    expect(config.issuer).toContain(`/${TENANT}/v2.0`);
  });

  it('accepts a matching explicit tenant (env or config file, case-insensitive)', () => {
    const path = write('t.json', validDir({ tenant: { id: TENANT } }));
    expect(loadConfig(env({ SEED_FILE: path, TENANT_ID: TENANT.toUpperCase() })).tenantId).toBe(
      TENANT,
    );
    const cfgPath = write('config.json', { tenantId: TENANT });
    expect(loadConfig(env({ SEED_FILE: path, CONFIG_FILE: cfgPath })).tenantId).toBe(TENANT);
  });

  it('fails when the file tenant.id differs from TENANT_ID', () => {
    const path = write('t.json', validDir({ tenant: { id: TENANT } }));
    try {
      loadConfig(env({ SEED_FILE: path, TENANT_ID: DEFAULTS.tenantId }));
      throw new Error('expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).issues.map((i) => i.key)).toContain('SEED_FILE:tenant.id');
    }
  });

  it('keeps the spelling of an explicit tenant id and compares case-insensitively', () => {
    const mixed = 'ABCDEF01-aaaa-4bbb-8ccc-0123456789AB';
    expect(loadConfig(env({ TENANT_ID: mixed })).tenantId).toBe(mixed);
    const cfg = write('config.json', { tenantId: mixed });
    expect(loadConfig(env({ CONFIG_FILE: cfg })).tenantId).toBe(mixed);
    const path = write('t.json', validDir({ tenant: { id: mixed.toLowerCase() } }));
    // Explicit spelling wins; a file-supplied id is lower-case.
    expect(loadConfig(env({ SEED_FILE: path, TENANT_ID: mixed })).tenantId).toBe(mixed);
    expect(loadConfig(env({ SEED_FILE: path })).tenantId).toBe(mixed.toLowerCase());
  });

  it('keeps the default tenant when the file has no tenant.id', () => {
    const path = write('t.json', validDir());
    expect(loadConfig(env({ SEED_FILE: path })).tenantId).toBe(DEFAULTS.tenantId);
  });
});
