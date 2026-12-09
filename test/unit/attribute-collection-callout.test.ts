import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResolvedFlowAttribute } from '../../src/config/directoryFile.js';
import { loadConfig, type ConfigError } from '../../src/config/loadConfig.js';
import {
  buildAttributeCollectionPayload,
  DEFAULT_BLOCK_TITLE,
  DEFAULT_VALIDATION_MESSAGE,
  interpretStartResponse,
  interpretSubmitResponse,
  type AttributeCollectionContext,
} from '../../src/identity/attributeCollectionCallout.js';
import { TMP_DIR } from '../helpers/constants.js';

const attributes: ResolvedFlowAttribute[] = [
  { name: 'givenName', dataType: 'string', custom: false },
  { name: 'Points', dataType: 'int64', custom: true },
  { name: 'Terms', dataType: 'boolean', custom: true },
];
const config = {
  directory: {
    extensionAppId: 'dddddddd-1111-0000-0000-000000000001',
    customAttributes: [
      { name: 'Points', dataType: 'int64' },
      { name: 'Terms', dataType: 'boolean' },
    ],
    tenant: { domain: 'x.dev' },
  },
} as unknown as AttributeCollectionContext['config'];
const EXT = 'extension_dddddddd111100000000000000000001_';
const ctx = { config, attributes };
const JSON_CT = 'application/json';
const body = (action: Record<string, unknown>): string =>
  JSON.stringify({ data: { actions: [action] } });
const START = 'microsoft.graph.attributeCollectionStart.';
const SUBMIT = 'microsoft.graph.attributeCollectionSubmit.';

describe('buildAttributeCollectionPayload', () => {
  const context = {
    tenantId: '11111111-2222-3333-4444-555555555555',
    config,
    client: { appId: 'cccccccc-1111-0000-0000-000000000002', displayName: 'App' },
    email: 'a@x.dev',
    attributes,
    values: { givenName: 'Ann', Points: 3 },
  } as unknown as AttributeCollectionContext;

  it('uses the documented types, wire names and defaults', () => {
    const p = buildAttributeCollectionPayload('submit', context);
    expect(p.type).toBe('microsoft.graph.authenticationEvent.attributeCollectionSubmit');
    expect(p.data['@odata.type']).toBe('microsoft.graph.onAttributeCollectionSubmitCalloutData');
    expect(p.source).toBe(`/tenants/${context.tenantId}/applications/${context.client.appId}`);
    expect(p.data.userSignUpInfo.attributes).toEqual({
      givenName: {
        '@odata.type': 'microsoft.graph.stringDirectoryAttributeValue',
        value: 'Ann',
        attributeType: 'builtIn',
      },
      [`${EXT}Points`]: {
        '@odata.type': 'microsoft.graph.int64DirectoryAttributeValue',
        value: 3,
        attributeType: 'directorySchemaExtension',
      },
      [`${EXT}Terms`]: {
        '@odata.type': 'microsoft.graph.booleanDirectoryAttributeValue',
        value: false,
        attributeType: 'directorySchemaExtension',
      },
    });
    expect(p.data.userSignUpInfo.identities).toEqual([
      { signInType: 'email', issuer: 'x.dev', issuerAssignedId: 'a@x.dev' },
    ]);
  });

  it('start differs only in the event types', () => {
    const p = buildAttributeCollectionPayload('start', context);
    expect(p.type).toBe('microsoft.graph.authenticationEvent.attributeCollectionStart');
    expect(p.data['@odata.type']).toBe('microsoft.graph.onAttributeCollectionStartCalloutData');
  });
});

describe('interpretStartResponse', () => {
  const run = (b: string, status = 200) => interpretStartResponse(status, JSON_CT, b, ctx);

  it('continue', () => {
    expect(run(body({ '@odata.type': `${START}continueWithDefaultBehavior` }))).toEqual({
      ok: true,
      outcome: { kind: 'continue' },
    });
  });

  it('prefill: wire names to attribute names, extras ignored, case of the type ignored', () => {
    const r = run(
      body({
        '@odata.type': `#${START}SetPrefillValues`,
        inputs: { givenname: 'Ann', [`${EXT}Points`]: 5, other: 'x' },
      }),
    );
    expect(r).toEqual({
      ok: true,
      outcome: { kind: 'prefill', values: { givenName: 'Ann', Points: 5 } },
    });
  });

  it('prefill: a mistyped value is 1003003', () => {
    const r = run(
      body({ '@odata.type': `${START}setPrefillValues`, inputs: { [`${EXT}Points`]: 'x' } }),
    );
    expect(r).toMatchObject({ ok: false, errorCode: 1003003 });
  });

  it('block: title defaults, message is required', () => {
    expect(run(body({ '@odata.type': `${START}showBlockPage`, message: 'No' }))).toEqual({
      ok: true,
      outcome: { kind: 'block', title: DEFAULT_BLOCK_TITLE, message: 'No' },
    });
    expect(run(body({ '@odata.type': `${START}showBlockPage` }))).toMatchObject({
      ok: false,
      errorCode: 1003003,
    });
  });

  it('a submit action, a missing action and a 500 are failures', () => {
    expect(run(body({ '@odata.type': `${SUBMIT}continueWithDefaultBehavior` }))).toMatchObject({
      errorCode: 1003012,
    });
    expect(run(JSON.stringify({ data: { actions: [] } }))).toMatchObject({ errorCode: 1003010 });
    expect(run('{}', 500)).toMatchObject({ errorCode: 1003002, retryable: true });
  });
});

describe('interpretSubmitResponse', () => {
  const run = (b: string) => interpretSubmitResponse(200, JSON_CT, b, ctx);

  it('modify', () => {
    expect(
      run(
        body({
          '@odata.type': `${SUBMIT}modifyAttributeValues`,
          attributes: { [`${EXT}Terms`]: 'true' },
        }),
      ),
    ).toEqual({ ok: true, outcome: { kind: 'modify', values: { Terms: true } } });
  });

  it('validation error: message defaults, errors keyed by attribute name', () => {
    expect(
      run(
        body({
          '@odata.type': `${SUBMIT}ShowValidationError`,
          attributeErrors: { givenName: 'bad', [`${EXT}Points`]: 'worse', nope: 'x' },
        }),
      ),
    ).toEqual({
      ok: true,
      outcome: {
        kind: 'validationError',
        message: DEFAULT_VALIDATION_MESSAGE,
        attributeErrors: { givenName: 'bad', Points: 'worse' },
      },
    });
  });

  it('validation error: a non-string error text is 1003003', () => {
    expect(
      run(
        body({ '@odata.type': `${SUBMIT}showValidationError`, attributeErrors: { givenName: 1 } }),
      ),
    ).toMatchObject({ errorCode: 1003003 });
  });

  it('block and continue', () => {
    expect(
      run(body({ '@odata.type': `${SUBMIT}showBlockPage`, title: 'T', message: 'M' })),
    ).toEqual({ ok: true, outcome: { kind: 'block', title: 'T', message: 'M' } });
    expect(run(body({ '@odata.type': `${SUBMIT}continueWithDefaultBehavior` }))).toEqual({
      ok: true,
      outcome: { kind: 'continue' },
    });
  });
});

describe('loadConfig — attribute collection callouts', () => {
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    NODE_ENV: 'test',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.does-not-exist.json`),
    ...extra,
  });

  it('is off by default and for an empty URL', () => {
    expect(loadConfig(env()).attributeCollectionCallout).toBeUndefined();
    expect(
      loadConfig(env({ ATTRIBUTE_COLLECTION_START_URL: '' })).attributeCollectionCallout,
    ).toBeUndefined();
  });

  it('configures each event on its own with shared resource, timeout, retries and apps', () => {
    const c = loadConfig(
      env({
        ATTRIBUTE_COLLECTION_SUBMIT_URL: 'http://127.0.0.1:5000/submit',
        ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE: 'api://r',
        ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS: 'a, b',
        ATTRIBUTE_COLLECTION_CALLOUT_MAX_RETRIES: '0',
      }),
    ).attributeCollectionCallout;
    expect(c).toEqual({
      submit: {
        url: 'http://127.0.0.1:5000/submit',
        resource: 'api://r',
        timeoutMs: 2000,
        maxRetries: 0,
      },
      appIds: ['a', 'b'],
    });
  });

  it('requires the resource and a valid timeout', () => {
    const keys = (e: NodeJS.ProcessEnv): string[] => {
      try {
        loadConfig(e);
      } catch (err) {
        return (err as ConfigError).issues.map((i) => i.key);
      }
      return [];
    };
    const url = { ATTRIBUTE_COLLECTION_START_URL: 'http://127.0.0.1:5000/start' };
    expect(keys(env(url))).toEqual(['ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE']);
    expect(
      keys(
        env({
          ...url,
          ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE: 'api://r',
          ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS: '5',
        }),
      ),
    ).toEqual(['ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS']);
  });
});
