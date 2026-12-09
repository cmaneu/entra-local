import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Hosted (browser) self-service sign-up through user flows (spec 2026-12-05_40-external-id-ciam-directory): an app in a flow
 * collects the flow's attributes and gets an `emailAddress` identity; an app in no flow keeps the
 * given name / surname / display name form. The duplicate check covers identities.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

// Ids from entra-local.directory.example.json.
const FLOW_APP = 'cccccccc-1111-0000-0000-000000000002';
const FLOW_REDIRECT = 'http://localhost:5173';
const PLAIN_APP = 'cccccccc-1111-0000-0000-000000000003'; // in no flow
const PLAIN_REDIRECT = 'myapp://auth';
const DOMAIN = 'example.onmicrosoft.com';
const COMPANY = '__el_attr_Company';
const POINTS = '__el_attr_LoyaltyPoints';
const TERMS = '__el_attr_AcceptedTerms';

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

function directoryDoc(): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: { attributes: string[] }[];
  };
  doc.userFlows[0]!.attributes = [
    'givenName',
    'surname',
    'Company',
    'LoyaltyPoints',
    'AcceptedTerms',
  ];
  return doc as unknown as Record<string, unknown>;
}

async function start(overrides: Parameters<typeof buildTestApp>[0] = {}): Promise<void> {
  ctx = await buildTestApp({
    selfServiceSignUp: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(directoryDoc(), 'test-directory.json'),
    ...overrides,
  });
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

function unescapeHtml(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescapeHtml(m[1]!);
}

const post = (fields: Record<string, string>) =>
  ctx.inject({ method: 'POST', url: AUTHORIZE_PATH, headers: FORM_HEADERS, payload: form(fields) });

interface Flow {
  state: string;
  ss: string;
}

/** `prompt=create` → e-mail → code, returning the profile page and the carried state. */
async function reachProfile(clientId: string, redirect: string, email: string) {
  const verifier = randomBytes(32).toString('base64url');
  const authorize = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: 'openid profile',
      prompt: 'create',
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()}`,
  });
  expect(authorize.statusCode, authorize.body).toBe(200);
  const state = inputValue(authorize.body, '__el_state');
  const verify = await post({
    __el_state: state,
    __el_flow: 'signup',
    __el_ss_step: 'email',
    __el_ss_email: email,
  });
  expect(verify.statusCode).toBe(200);
  const code = /data-testid="el-simulated-code">(\d{6})</.exec(verify.body)![1]!;
  const profile = await post({
    __el_state: state,
    __el_flow: 'signup',
    __el_ss: inputValue(verify.body, '__el_ss'),
    __el_ss_step: 'code',
    __el_code: code,
  });
  expect(profile.statusCode).toBe(200);
  const flow: Flow = { state, ss: inputValue(profile.body, '__el_ss') };
  return { flow, profile, authorize };
}

const submitProfile = (flow: Flow, fields: Record<string, string>) =>
  post({
    __el_state: flow.state,
    __el_flow: 'signup',
    __el_ss: flow.ss,
    __el_ss_step: 'profile',
    ...fields,
  });

const FULL: Record<string, string> = {
  __el_given: 'Nora',
  __el_surname: 'Newuser',
  [COMPANY]: 'Acme',
  [POINTS]: '12',
  [TERMS]: 'true',
};

describe('app in a user flow', () => {
  it('renders the flow attributes by type, with required markers', async () => {
    await start();
    const { profile } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'nora@example.test');
    const html = profile.body;
    expect(html).toContain('name="__el_given"');
    expect(html).toContain('name="__el_surname"');
    expect(html).not.toContain('name="__el_displayname"');
    expect(html).toMatch(/type="text" name="__el_attr_Company"/);
    expect(html).toMatch(/type="checkbox" name="__el_attr_AcceptedTerms"/);
    // LoyaltyPoints is not in the example flow by default but this test adds it: a number input.
    expect(html).toMatch(/type="number" step="1" name="__el_attr_LoyaltyPoints"/);
    expect(html).toContain('class="req"');
  });

  it('rejects a missing required attribute and re-renders the typed values', async () => {
    await start();
    const { flow } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'nora@example.test');
    const res = await submitProfile(flow, { ...FULL, [COMPANY]: '', [TERMS]: '' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('role="alert"');
    expect(res.body).toContain('Company');
    expect(res.body).toContain('Accept');
    expect(res.body).toContain('value="Nora"');
    expect(ctx.app.store.users.getByUpn('nora@example.test')).toBeUndefined();
  });

  it('rejects a non-integer number', async () => {
    await start();
    const { flow } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'nora@example.test');
    const res = await submitProfile(flow, { ...FULL, [POINTS]: '1.5' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('LoyaltyPoints');
    expect(ctx.app.store.users.getByUpn('nora@example.test')).toBeUndefined();
  });

  it('creates the user with the emailAddress identity and the custom attributes', async () => {
    await start();
    const { flow } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'Nora@Example.test');
    const res = await submitProfile(flow, FULL);
    expect(res.statusCode, res.body).toBe(302);
    expect(res.headers.location).toContain(FLOW_REDIRECT);

    const user = ctx.app.store.users.getByUpn('nora@example.test')!;
    expect(user.givenName).toBe('Nora');
    expect(user.displayName).toBe('Nora Newuser');
    expect(user.customAttributes).toEqual({
      Company: 'Acme',
      LoyaltyPoints: 12,
      AcceptedTerms: true,
    });
    expect(ctx.app.store.users.listIdentities(user.id)).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'nora@example.test' },
    ]);
  });

  it('rejects an address held only by an identity, at the e-mail step', async () => {
    await start();
    const holder = ctx.app.store.users.create({
      tenantId: ctx.config.tenantId,
      userPrincipalName: 'holder-guid@example.onmicrosoft.com',
      displayName: 'Holder',
    });
    ctx.app.store.users.replaceIdentities(holder.id, [
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'taken@example.test' },
    ]);
    const { authorize } = await (async () => {
      const verifier = randomBytes(32).toString('base64url');
      const authorize = await ctx.inject({
        method: 'GET',
        url: `${AUTHORIZE_PATH}?${new URLSearchParams({
          client_id: FLOW_APP,
          response_type: 'code',
          redirect_uri: FLOW_REDIRECT,
          scope: 'openid',
          prompt: 'create',
          code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
          code_challenge_method: 'S256',
        }).toString()}`,
      });
      return { authorize };
    })();
    const res = await post({
      __el_state: inputValue(authorize.body, '__el_state'),
      __el_flow: 'signup',
      __el_ss_step: 'email',
      __el_ss_email: 'Taken@Example.test',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('already');
    expect(res.body).not.toContain('el-simulated-code');
  });

  it('rejects at the final step an address claimed by an identity meanwhile', async () => {
    await start();
    const { flow } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'late@example.test');
    const holder = ctx.app.store.users.create({
      tenantId: ctx.config.tenantId,
      userPrincipalName: 'late-guid@example.onmicrosoft.com',
      displayName: 'Holder',
    });
    ctx.app.store.users.replaceIdentities(holder.id, [
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'late@example.test' },
    ]);
    const res = await submitProfile(flow, FULL);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('already');
    expect(ctx.app.store.users.getByUpn('late@example.test')).toBeUndefined();
  });
});

describe('dotless e-mail addresses', () => {
  it('signs up dev@contoso through a user flow', async () => {
    await start();
    const { flow } = await reachProfile(FLOW_APP, FLOW_REDIRECT, 'dev@contoso');
    const res = await submitProfile(flow, FULL);
    expect(res.statusCode, res.body).toBe(302);
    const user = ctx.app.store.users.getByUpn('dev@contoso')!;
    expect(user.mail).toBe('dev@contoso');
    expect(ctx.app.store.users.listIdentities(user.id)).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'dev@contoso' },
    ]);
  });
});

describe('app in no flow', () => {
  it('keeps the given name / surname / display name form', async () => {
    await start();
    const { profile } = await reachProfile(PLAIN_APP, PLAIN_REDIRECT, 'pat@example.test');
    expect(profile.body).toContain('name="__el_given"');
    expect(profile.body).toContain('name="__el_surname"');
    expect(profile.body).toContain('name="__el_displayname"');
    expect(profile.body).not.toContain('__el_attr_');
  });

  it('requires given name and surname', async () => {
    await start();
    const { flow } = await reachProfile(PLAIN_APP, PLAIN_REDIRECT, 'pat@example.test');
    const res = await submitProfile(flow, { __el_given: 'Pat', __el_surname: '' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Enter your given name and surname.');
  });

  it('creates the user, keeps an explicit display name and adds the emailAddress identity', async () => {
    await start();
    const { flow } = await reachProfile(PLAIN_APP, PLAIN_REDIRECT, 'pat@example.test');
    const res = await submitProfile(flow, {
      __el_given: 'Pat',
      __el_surname: 'Doe',
      __el_displayname: 'Patty D',
    });
    expect(res.statusCode, res.body).toBe(302);
    const user = ctx.app.store.users.getByUpn('pat@example.test')!;
    expect(user.displayName).toBe('Patty D');
    expect(user.customAttributes).toEqual({});
    expect(ctx.app.store.users.listIdentities(user.id)).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'pat@example.test' },
    ]);
  });

  it('defaults the display name to "given surname"', async () => {
    await start();
    const { flow } = await reachProfile(PLAIN_APP, PLAIN_REDIRECT, 'pat@example.test');
    const res = await submitProfile(flow, { __el_given: 'Pat', __el_surname: 'Doe' });
    expect(res.statusCode).toBe(302);
    expect(ctx.app.store.users.getByUpn('pat@example.test')!.displayName).toBe('Pat Doe');
  });
});
