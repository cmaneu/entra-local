import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for the OnAttributeCollectionStart / OnAttributeCollectionSubmit callouts: a
 * real `node:http` receiver on 127.0.0.1 scripted per test, the app driven in-process through the
 * hosted sign-up pages and the native-authentication sign-up API.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const SU = `/${T}/signup/v1.0`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const ALL_TYPES = 'password oob redirect';
const PASSWORD = SEED.userPassword;

const NATIVE_SPA = 'cccccccc-1111-0000-0000-000000000002';
const NATIVE_DAEMON = 'cccccccc-1111-0000-0000-000000000004';
const EXT = 'extension_dddddddd111100000000000000000001_';
const COMPANY = `${EXT}Company`;
const POINTS = `${EXT}LoyaltyPoints`;
const TERMS = `${EXT}AcceptedTerms`;
const NEW_EMAIL = 'ann.lee@example.dev';
const HOSTED_SPA = SEED.appSpaId;
const HOSTED_REDIRECT = SEED.spaRedirectUri;
const HOSTED_SCOPE = `openid profile offline_access api://${HOSTED_SPA}/${SEED.spaScopeValue}`;

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

const START_DATA = 'microsoft.graph.onAttributeCollectionStartResponseData';
const SUBMIT_DATA = 'microsoft.graph.onAttributeCollectionSubmitResponseData';
const START = 'microsoft.graph.attributeCollectionStart.';
const SUBMIT = 'microsoft.graph.attributeCollectionSubmit.';

function answer(data: string, action: Record<string, unknown>): string {
  return JSON.stringify({ data: { '@odata.type': data, actions: [action] } });
}
const startAnswer = (action: string, more: Record<string, unknown> = {}): string =>
  answer(START_DATA, { '@odata.type': START + action, ...more });
const submitAnswer = (action: string, more: Record<string, unknown> = {}): string =>
  answer(SUBMIT_DATA, { '@odata.type': SUBMIT + action, ...more });

// ---- the receiver ------------------------------------------------------------------------------

interface Reply {
  status?: number;
  contentType?: string;
  body: string;
}
interface Received {
  path: string;
  authorization: string | undefined;
  body: {
    type: string;
    source: string;
    data: {
      '@odata.type': string;
      authenticationContext: Record<string, unknown>;
      userSignUpInfo: {
        attributes: Record<
          string,
          { '@odata.type': string; value: unknown; attributeType: string }
        >;
        identities: Record<string, string>[];
      };
    };
  };
}

class Receiver {
  readonly requests: Received[] = [];
  start: Reply = { body: startAnswer('continueWithDefaultBehavior') };
  submit: Reply = { body: submitAnswer('continueWithDefaultBehavior') };
  private server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      this.requests.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Received['body'],
      });
      const reply = req.url?.startsWith('/start') ? this.start : this.submit;
      res.writeHead(reply.status ?? 200, {
        'content-type': reply.contentType ?? 'application/json',
      });
      res.end(reply.body);
    });
  });
  origin = '';

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  of(path: string): Received[] {
    return this.requests.filter((r) => r.path.startsWith(path));
  }
}

let receiver: Receiver;
let ctx: TestApp;

beforeEach(async () => {
  receiver = new Receiver();
  await receiver.listen();
});
afterEach(async () => {
  await ctx?.close();
  await receiver.stop();
});

function callout(
  resource: string,
  which: ('start' | 'submit')[] = ['start', 'submit'],
): Partial<Config> {
  const endpoint = (path: string) => ({
    url: `${receiver.origin}${path}`,
    resource,
    timeoutMs: 2000,
    maxRetries: 0,
  });
  return {
    attributeCollectionCallout: {
      ...(which.includes('start') ? { start: endpoint('/start') } : {}),
      ...(which.includes('submit') ? { submit: endpoint('/submit') } : {}),
      appIds: [],
    },
  };
}

// ---- helpers -----------------------------------------------------------------------------------

const post = (path: string, fields: Record<string, string>) =>
  ctx.inject({
    method: 'POST',
    url: path,
    headers: FORM_HEADERS,
    payload: new URLSearchParams(fields).toString(),
  });
type Res = Awaited<ReturnType<typeof post>>;
const json = (res: Res): Record<string, unknown> => res.json() as Record<string, unknown>;
const tokenOf = (res: Res): string => json(res).continuation_token as string;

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

async function startNative(over: Partial<Config> = callout(NATIVE_DAEMON)): Promise<void> {
  ctx = await buildTestApp({
    nativeAuth: true,
    selfServiceSignUp: true,
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(directoryDoc(), 'test-directory.json'),
    ...over,
  });
}

async function startHosted(over: Partial<Config> = callout(`api://${SEED.appDaemonId}`)) {
  ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true, ...over });
}

const FULL = {
  givenName: 'Ann',
  surname: 'Lee',
  [COMPANY]: 'Acme',
  [POINTS]: '12',
  [TERMS]: 'true',
};

/** Native sign-up up to the attributes request; returns the token that asks for them. */
async function nativeToAttributes(): Promise<{ token: string; res: Res }> {
  const started = await post(`${SU}/start`, {
    client_id: NATIVE_SPA,
    username: NEW_EMAIL,
    challenge_type: ALL_TYPES,
  });
  const challenged = await post(`${SU}/challenge`, {
    client_id: NATIVE_SPA,
    continuation_token: tokenOf(started),
    challenge_type: ALL_TYPES,
  });
  const outbox = await ctx.inject({ method: 'GET', url: `/admin/api/outbox?to=${NEW_EMAIL}` });
  const code = (outbox.json() as { value: { code: string }[] }).value[0]!.code;
  const needPassword = await post(`${SU}/continue`, {
    client_id: NATIVE_SPA,
    continuation_token: tokenOf(challenged),
    grant_type: 'oob',
    oob: code,
  });
  const res = await post(`${SU}/continue`, {
    client_id: NATIVE_SPA,
    continuation_token: tokenOf(needPassword),
    grant_type: 'password',
    password: PASSWORD,
  });
  return { token: tokenOf(res), res };
}

const submitAttributes = (token: string, attributes: Record<string, unknown>) =>
  post(`${SU}/continue`, {
    client_id: NATIVE_SPA,
    continuation_token: token,
    grant_type: 'attributes',
    attributes: JSON.stringify(attributes),
  });

const userByMail = (mail: string) =>
  ctx.app.store.users.list({ top: 1000 }).find((u) => u.mail === mail);

// hosted page driving
const unescapeHtml = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescapeHtml(m[1]!);
}

/** Hosted sign-up to the profile page (e-mail, code); returns the page and the form's hidden state. */
async function hostedToProfile(
  email: string,
): Promise<{ page: Res; hidden: Record<string, string> }> {
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    client_id: HOSTED_SPA,
    response_type: 'code',
    redirect_uri: HOSTED_REDIRECT,
    scope: HOSTED_SCOPE,
    state: 'st1',
    code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'create',
  });
  const entry = await ctx.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${query.toString()}` });
  const state = inputValue(entry.body, '__el_state');
  const verify = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_flow: 'signup',
    __el_ss_step: 'email',
    __el_ss_email: email,
  });
  const code = /data-testid="el-simulated-code">(\d{6})</.exec(verify.body)![1]!;
  const ss = inputValue(verify.body, '__el_ss');
  const page = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_flow: 'signup',
    __el_ss_step: 'code',
    __el_ss: ss,
    __el_code: code,
  });
  return {
    page,
    hidden:
      page.statusCode === 200 && page.body.includes('name="__el_ss"')
        ? { __el_state: state, __el_flow: 'signup', __el_ss: inputValue(page.body, '__el_ss') }
        : {},
  };
}

const hostedSubmit = (hidden: Record<string, string>, fields: Record<string, string>) =>
  post(AUTHORIZE_PATH, {
    ...hidden,
    __el_ss_step: 'profile',
    __el_newpassword: PASSWORD,
    __el_confirm: PASSWORD,
    ...fields,
  });

// ---- native ------------------------------------------------------------------------------------

describe('native sign-up', () => {
  it('Start fires when the attributes are first asked for; Submit when they are all there', async () => {
    await startNative();
    const { token, res } = await nativeToAttributes();
    expect(json(res).error).toBe('attributes_required');
    expect(receiver.of('/start')).toHaveLength(1);
    expect(receiver.of('/submit')).toHaveLength(0);

    const start = receiver.requests[0]!;
    expect(start.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(start.body.type).toBe('microsoft.graph.authenticationEvent.attributeCollectionStart');
    expect(start.body.data['@odata.type']).toBe(
      'microsoft.graph.onAttributeCollectionStartCalloutData',
    );
    expect(start.body.data.userSignUpInfo.identities).toEqual([
      { signInType: 'email', issuer: 'example.onmicrosoft.com', issuerAssignedId: NEW_EMAIL },
    ]);
    expect(start.body.data.userSignUpInfo.attributes[COMPANY]).toEqual({
      '@odata.type': 'microsoft.graph.stringDirectoryAttributeValue',
      value: null,
      attributeType: 'directorySchemaExtension',
    });

    const done = await submitAttributes(token, FULL);
    expect(done.statusCode).toBe(200);
    expect(receiver.of('/start')).toHaveLength(1);
    const submit = receiver.of('/submit')[0]!;
    expect(submit.body.type).toBe('microsoft.graph.authenticationEvent.attributeCollectionSubmit');
    const attrs = submit.body.data.userSignUpInfo.attributes;
    expect(attrs.givenName).toEqual({
      '@odata.type': 'microsoft.graph.stringDirectoryAttributeValue',
      value: 'Ann',
      attributeType: 'builtIn',
    });
    expect(attrs[POINTS]).toMatchObject({
      '@odata.type': 'microsoft.graph.int64DirectoryAttributeValue',
      value: 12,
    });
    expect(attrs[TERMS]).toMatchObject({
      '@odata.type': 'microsoft.graph.booleanDirectoryAttributeValue',
      value: true,
    });
  });

  it('modifyAttributeValues overwrites what the user submitted', async () => {
    await startNative();
    receiver.submit = {
      body: submitAnswer('modifyAttributeValues', {
        attributes: { givenName: 'Annabel', [POINTS]: 99, unknown: 'ignored' },
      }),
    };
    const { token } = await nativeToAttributes();
    expect((await submitAttributes(token, FULL)).statusCode).toBe(200);
    const user = userByMail(NEW_EMAIL)!;
    expect(user.givenName).toBe('Annabel');
    expect(user.customAttributes.LoyaltyPoints).toBe(99);
    expect(user.surname).toBe('Lee');
  });

  it('showValidationError answers attribute_validation_failed with a token to resubmit', async () => {
    await startNative();
    receiver.submit = {
      body: submitAnswer('showValidationError', {
        message: 'Fix these.',
        attributeErrors: { [COMPANY]: 'Unknown company', nope: 'ignored' },
      }),
    };
    const { token } = await nativeToAttributes();
    const res = await submitAttributes(token, FULL);
    expect(res.statusCode).toBe(400);
    const body = json(res);
    expect(body.error).toBe('invalid_grant');
    expect(body.suberror).toBe('attribute_validation_failed');
    expect(body.invalid_attributes).toEqual([{ name: COMPANY }]);
    expect(body.error_description).toContain('Fix these.');
    expect(body.error_description).toContain(`${COMPANY}: Unknown company`);
    expect(typeof body.continuation_token).toBe('string');
    expect(userByMail(NEW_EMAIL)).toBeUndefined();

    // The client resubmits with the new token; once the receiver agrees, the user is created.
    receiver.submit = { body: submitAnswer('continueWithDefaultBehavior') };
    expect((await submitAttributes(body.continuation_token as string, FULL)).statusCode).toBe(200);
    expect(userByMail(NEW_EMAIL)).toBeDefined();
  });

  it('a Submit callout that blanks a required attribute on the oob step leaves a token that resubmits attributes', async () => {
    await startNative();
    receiver.submit = {
      body: submitAnswer('modifyAttributeValues', { attributes: { givenName: '' } }),
    };
    // Every attribute and the password come with /start, so the code is the last step before Submit.
    const started = await post(`${SU}/start`, {
      client_id: NATIVE_SPA,
      username: NEW_EMAIL,
      password: PASSWORD,
      attributes: JSON.stringify(FULL),
      challenge_type: ALL_TYPES,
    });
    const challenged = await post(`${SU}/challenge`, {
      client_id: NATIVE_SPA,
      continuation_token: tokenOf(started),
      challenge_type: ALL_TYPES,
    });
    const outbox = await ctx.inject({ method: 'GET', url: `/admin/api/outbox?to=${NEW_EMAIL}` });
    const code = (outbox.json() as { value: { code: string }[] }).value[0]!.code;
    const rejected = await post(`${SU}/continue`, {
      client_id: NATIVE_SPA,
      continuation_token: tokenOf(challenged),
      grant_type: 'oob',
      oob: code,
    });
    expect(rejected.statusCode).toBe(400);
    expect(json(rejected).suberror).toBe('attribute_validation_failed');
    expect(userByMail(NEW_EMAIL)).toBeUndefined();

    // The code is spent, so the token it came with must ask for the attributes, not another code.
    receiver.submit = { body: submitAnswer('continueWithDefaultBehavior') };
    const retry = await submitAttributes(tokenOf(rejected), FULL);
    expect(retry.statusCode).toBe(200);
    expect(userByMail(NEW_EMAIL)).toBeDefined();
  });

  it('a page-level message without attributeErrors reaches the client in error_description', async () => {
    await startNative();
    receiver.submit = {
      body: submitAnswer('showValidationError', { message: 'Registration is closed today.' }),
    };
    const { token } = await nativeToAttributes();
    const body = json(await submitAttributes(token, FULL));
    expect(body.suberror).toBe('attribute_validation_failed');
    expect(body.invalid_attributes).toEqual([]);
    expect(body.error_description).toContain('Registration is closed today.');
  });

  it('showBlockPage at Start ends the sign-up with the message', async () => {
    await startNative();
    receiver.start = {
      body: startAnswer('showBlockPage', { title: 'Hold tight...', message: 'Come back later.' }),
    };
    const { res } = await nativeToAttributes();
    expect(res.statusCode).toBe(400);
    expect(json(res).error).toBe('access_denied');
    expect(json(res).error_description).toContain('Come back later.');
    expect(receiver.of('/submit')).toHaveLength(0);
  });

  it('showBlockPage at Submit creates no user', async () => {
    await startNative();
    receiver.submit = { body: submitAnswer('showBlockPage', { message: 'Pending approval.' }) };
    const { token } = await nativeToAttributes();
    const res = await submitAttributes(token, FULL);
    expect(res.statusCode).toBe(400);
    expect(json(res).error_description).toContain('Pending approval.');
    expect(userByMail(NEW_EMAIL)).toBeUndefined();
  });

  it('a failing receiver fails the step with server_error 1100001 and the inner code', async () => {
    await startNative();
    receiver.start = { status: 500, body: 'boom' };
    const { res } = await nativeToAttributes();
    expect(res.statusCode).toBe(400);
    expect(json(res).error).toBe('server_error');
    expect(json(res).error_description).toContain('1003002');
  });

  it('an unknown action is 1003012', async () => {
    await startNative();
    receiver.start = { body: startAnswer('somethingElse') };
    expect(json((await nativeToAttributes()).res).error_description).toContain('1003012');
  });

  it('a start-only configuration never calls Submit', async () => {
    await startNative(callout(NATIVE_DAEMON, ['start']));
    const { token } = await nativeToAttributes();
    expect((await submitAttributes(token, FULL)).statusCode).toBe(200);
    expect(receiver.of('/submit')).toHaveLength(0);
  });

  it('feature off: no request is made and the sign-up behaves as before', async () => {
    await startNative({});
    const { token } = await nativeToAttributes();
    expect((await submitAttributes(token, FULL)).statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(0);
  });

  it('the app id filter keeps other clients out of the callouts', async () => {
    await startNative({
      attributeCollectionCallout: {
        ...callout(NATIVE_DAEMON).attributeCollectionCallout!,
        appIds: ['cccccccc-1111-0000-0000-0000000000ff'],
      },
    });
    const { token } = await nativeToAttributes();
    expect((await submitAttributes(token, FULL)).statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(0);
  });
});

// ---- hosted ------------------------------------------------------------------------------------

describe('hosted sign-up', () => {
  it('Start prefills the form (and posts the documented payload)', async () => {
    await startHosted();
    receiver.start = {
      body: startAnswer('setPrefillValues', { inputs: { givenName: 'Pre', surname: 'Filled' } }),
    };
    const { page } = await hostedToProfile('nora.new@example.test');
    expect(page.statusCode).toBe(200);
    expect(inputValue(page.body, '__el_given')).toBe('Pre');
    expect(inputValue(page.body, '__el_surname')).toBe('Filled');
    const start = receiver.of('/start')[0]!;
    expect(start.body.data.userSignUpInfo.identities[0]).toMatchObject({
      signInType: 'email',
      issuerAssignedId: 'nora.new@example.test',
    });
    expect(Object.keys(start.body.data.userSignUpInfo.attributes)).toEqual([
      'givenName',
      'surname',
      'displayName',
    ]);
  });

  it('Start showBlockPage renders a block page with the title and message', async () => {
    await startHosted();
    receiver.start = {
      body: startAnswer('showBlockPage', { title: 'Hold tight...', message: 'Not today.' }),
    };
    const { page } = await hostedToProfile('nora.new@example.test');
    expect(page.statusCode).toBe(403);
    expect(page.body).toContain('Hold tight...');
    expect(page.body).toContain('Not today.');
    expect(page.body).not.toContain('__el_given');
  });

  it('Submit modifyAttributeValues is what the user is created from', async () => {
    await startHosted();
    receiver.submit = {
      body: submitAnswer('modifyAttributeValues', {
        attributes: { givenName: 'Nora-Modified', displayName: 'N. Modified' },
      }),
    };
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'New' });
    expect(res.statusCode).toBe(302);
    const user = userByMail('nora.new@example.test')!;
    expect(user.givenName).toBe('Nora-Modified');
    expect(user.displayName).toBe('N. Modified');
    expect(user.surname).toBe('New');
    const sent = receiver.of('/submit')[0]!.body.data.userSignUpInfo.attributes;
    expect(sent.givenName!.value).toBe('Nora');
  });

  it('Submit showValidationError re-renders the form with the message and attribute errors', async () => {
    await startHosted();
    receiver.submit = {
      body: submitAnswer('showValidationError', {
        message: 'Please fix the below errors to proceed.',
        attributeErrors: { surname: 'Surname is too short' },
      }),
    };
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'N' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Please fix the below errors to proceed.');
    expect(res.body).toContain('Surname is too short');
    expect(res.body).toContain('data-field="__el_surname"');
    expect(inputValue(res.body, '__el_given')).toBe('Nora');
    expect(userByMail('nora.new@example.test')).toBeUndefined();
  });

  it('Submit showBlockPage renders the block page and creates no user', async () => {
    await startHosted();
    receiver.submit = { body: submitAnswer('showBlockPage', { message: 'Pending approval.' }) };
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'New' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('Pending approval.');
    expect(userByMail('nora.new@example.test')).toBeUndefined();
  });

  it('escapes the receiver messages in the validation and block pages', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await startHosted();
    receiver.submit = {
      body: submitAnswer('showValidationError', {
        message: evil,
        attributeErrors: { surname: evil },
      }),
    };
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'N' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(evil);
    expect(res.body).toContain('&lt;img src=x onerror=alert(1)&gt;');

    receiver.submit = { body: submitAnswer('showBlockPage', { title: evil, message: evil }) };
    const blocked = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'New' });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.body).not.toContain(evil);
    expect(blocked.body).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('local validation failures do not reach the Submit callout', async () => {
    await startHosted();
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: '', __el_surname: 'New' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Enter your given name and surname.');
    expect(receiver.of('/submit')).toHaveLength(0);
  });

  it('a failing receiver shows an error page with the 1003xxx code', async () => {
    await startHosted();
    receiver.submit = { contentType: 'text/plain', body: 'nope' };
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'New' });
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain('1003006');
    expect(userByMail('nora.new@example.test')).toBeUndefined();
  });

  it('feature off: no request is made and the sign-up completes', async () => {
    await startHosted({});
    const { hidden } = await hostedToProfile('nora.new@example.test');
    const res = await hostedSubmit(hidden, { __el_given: 'Nora', __el_surname: 'New' });
    expect(res.statusCode).toBe(302);
    expect(receiver.requests).toHaveLength(0);
  });
});
