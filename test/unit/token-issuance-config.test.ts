import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../../src/config/defaults.js';
import type { ConfigError } from '../../src/config/loadConfig.js';
import { loadConfig } from '../../src/config/loadConfig.js';
import { TMP_DIR } from '../helpers/constants.js';

function baseEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.does-not-exist.json`),
    ...overrides,
  };
}

const createdFiles: string[] = [];
afterEach(() => {
  for (const f of createdFiles.splice(0)) rmSync(f, { force: true });
});

describe('loadConfig — token issuance callout', () => {
  const URL_ = 'http://127.0.0.1:5000/claims?x=1';
  const on = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    baseEnv({
      TOKEN_ISSUANCE_CALLOUT_URL: URL_,
      TOKEN_ISSUANCE_CALLOUT_RESOURCE: 'api://claims-receiver',
      ...extra,
    });
  const keysOf = (env: NodeJS.ProcessEnv): string[] => {
    try {
      loadConfig(env);
    } catch (err) {
      return (err as ConfigError).issues.map((i) => i.key);
    }
    return [];
  };

  it('is off by default and treats an empty URL as unset', () => {
    expect(loadConfig(baseEnv()).tokenIssuanceCallout).toBeUndefined();
    expect(
      loadConfig(baseEnv({ TOKEN_ISSUANCE_CALLOUT_URL: '' })).tokenIssuanceCallout,
    ).toBeUndefined();
  });

  it('applies the defaults (2000 ms, 1 retry, every app)', () => {
    expect(loadConfig(on()).tokenIssuanceCallout).toEqual({
      url: URL_,
      resource: 'api://claims-receiver',
      timeoutMs: DEFAULTS.tokenIssuanceCalloutTimeoutMs,
      maxRetries: DEFAULTS.tokenIssuanceCalloutMaxRetries,
      appIds: [],
    });
    expect(DEFAULTS.tokenIssuanceCalloutTimeoutMs).toBe(2000);
    expect(DEFAULTS.tokenIssuanceCalloutMaxRetries).toBe(1);
  });

  it('requires the resource with the URL and ignores it without', () => {
    expect(keysOf(baseEnv({ TOKEN_ISSUANCE_CALLOUT_URL: URL_ }))).toContain(
      'TOKEN_ISSUANCE_CALLOUT_RESOURCE',
    );
    expect(keysOf(on({ TOKEN_ISSUANCE_CALLOUT_RESOURCE: '' }))).toContain(
      'TOKEN_ISSUANCE_CALLOUT_RESOURCE',
    );
    expect(
      loadConfig(baseEnv({ TOKEN_ISSUANCE_CALLOUT_RESOURCE: 'api://x' })).tokenIssuanceCallout,
    ).toBeUndefined();
  });

  it('rejects a non-http URL and keeps timeout 200-2000 and retries 0-1', () => {
    expect(keysOf(on({ TOKEN_ISSUANCE_CALLOUT_URL: 'ftp://host/x' }))).toContain(
      'TOKEN_ISSUANCE_CALLOUT_URL',
    );
    expect(keysOf(on({ TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS: '199' }))).toContain(
      'TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS',
    );
    expect(keysOf(on({ TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES: '2' }))).toContain(
      'TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES',
    );
    expect(
      loadConfig(
        on({ TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS: '200', TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES: '0' }),
      ).tokenIssuanceCallout,
    ).toMatchObject({ timeoutMs: 200, maxRetries: 0 });
  });

  it('splits the app id list', () => {
    expect(
      loadConfig(on({ TOKEN_ISSUANCE_CALLOUT_APP_IDS: ' aaa , bbb,,' })).tokenIssuanceCallout
        ?.appIds,
    ).toEqual(['aaa', 'bbb']);
  });

  it('reads the nested config-file keys; env wins over the file', () => {
    const file = join(TMP_DIR, `${randomUUID()}.tic.json`);
    createdFiles.push(file);
    writeFileSync(
      file,
      JSON.stringify({
        tokenIssuanceCallout: {
          url: 'http://127.0.0.1:6000/cb',
          resource: 'api://from-file',
          timeoutMs: 500,
          maxRetries: 0,
          appIds: ['one', 'two'],
        },
      }),
    );
    expect(loadConfig(baseEnv({ CONFIG_FILE: file })).tokenIssuanceCallout).toEqual({
      url: 'http://127.0.0.1:6000/cb',
      resource: 'api://from-file',
      timeoutMs: 500,
      maxRetries: 0,
      appIds: ['one', 'two'],
    });
    const overridden = loadConfig(
      baseEnv({ CONFIG_FILE: file, TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS: '900' }),
    );
    expect(overridden.tokenIssuanceCallout).toMatchObject({
      timeoutMs: 900,
      resource: 'api://from-file',
    });
  });
});
