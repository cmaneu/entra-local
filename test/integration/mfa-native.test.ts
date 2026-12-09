import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';
import {
  MFA_APP,
  MFA_PASSWORD,
  MFA_USER,
  PLAIN_APP,
  mfaDirectory,
} from '../helpers/mfaDirectory.js';

/**
 * Native-authentication MFA: `mfa_required` after the password (when the client advertises the
 * capability), `/introspect`, `/challenge` with the method `id`, and `grant_type=mfa_oob`.
 */

const T = TEST_TENANT_ID;
const BASE = `/${T}/oauth2/v2.0`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const TYPES = 'password oob redirect';
const SCOPE = 'openid profile';

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

async function start(mfa: unknown = { required: true }): Promise<void> {
  ctx = await buildTestApp({
    nativeAuth: true,
    seedFile: 'test-directory.json',
    directory: mfaDirectory(mfa),
  });
}

const post = (path: string, fields: Record<string, string>) =>
  ctx.inject({
    method: 'POST',
    url: `${BASE}/${path}`,
    headers: FORM_HEADERS,
    payload: new URLSearchParams(fields).toString(),
  });

const initiate = (extra: Record<string, string> = {}, clientId = MFA_APP) =>
  post('initiate', { client_id: clientId, username: MFA_USER, challenge_type: TYPES, ...extra });

type Json = Record<string, unknown>;

/** initiate → challenge → password: the answer of the password token call. */
async function passwordStep(capabilities: string | undefined = 'mfa_required') {
  const init = await initiate(capabilities !== undefined ? { capabilities } : {});
  const t1 = (init.json() as Json).continuation_token as string;
  const ch = await post('challenge', { client_id: MFA_APP, continuation_token: t1 });
  const t2 = (ch.json() as Json).continuation_token as string;
  return post('token', {
    client_id: MFA_APP,
    continuation_token: t2,
    grant_type: 'password',
    password: MFA_PASSWORD,
    scope: SCOPE,
  });
}

const mfaToken = async (): Promise<string> =>
  ((await passwordStep()).json() as Json).continuation_token as string;

const introspect = (token: string) =>
  post('introspect', { client_id: MFA_APP, continuation_token: token });

describe('native MFA', () => {
  it('answers invalid_grant / mfa_required with a continuation token after the password', async () => {
    await start();
    const res = await passwordStep();
    expect(res.statusCode).toBe(400);
    const body = res.json() as Json;
    expect(body).toMatchObject({ error: 'invalid_grant', suberror: 'mfa_required' });
    expect(typeof body.continuation_token).toBe('string');
    expect(body.access_token).toBeUndefined();
  });

  it('lists the strong methods at /introspect', async () => {
    await start();
    const res = await introspect(await mfaToken());
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { continuation_token: string; methods: Json[] };
    expect(body.methods).toHaveLength(1);
    expect(body.methods[0]).toMatchObject({
      challenge_type: 'oob',
      challenge_channel: 'email',
      login_hint: 'a***a@ex**p**.dev',
    });
    expect(body.methods[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof body.continuation_token).toBe('string');
  });

  it('challenges with the method id, then mfa_oob issues tokens with amr pwd+mfa', async () => {
    await start();
    const intro = (await introspect(await mfaToken())).json() as {
      continuation_token: string;
      methods: { id: string }[];
    };
    const ch = await post('challenge', {
      client_id: MFA_APP,
      continuation_token: intro.continuation_token,
      id: intro.methods[0]!.id,
    });
    expect(ch.statusCode, ch.body).toBe(200);
    const chBody = ch.json() as Json;
    expect(chBody).toMatchObject({
      challenge_type: 'oob',
      binding_method: 'prompt',
      challenge_channel: 'email',
      code_length: 8,
    });
    const sent = ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!;
    expect(sent).toMatchObject({ surface: 'native', channel: 'email' });

    const tok = await post('token', {
      client_id: MFA_APP,
      continuation_token: chBody.continuation_token as string,
      grant_type: 'mfa_oob',
      oob: sent.code,
      scope: SCOPE,
    });
    expect(tok.statusCode, tok.body).toBe(200);
    const body = tok.json() as { id_token: string; access_token: string };
    expect(decodeJwt(body.id_token).amr).toEqual(['pwd', 'mfa']);
    expect(decodeJwt(body.access_token).amr).toEqual(['pwd', 'mfa']);
  });

  it('an mfa_oob code is single-use: replaying it is invalid_oob_value', async () => {
    await start();
    const ch = (
      await post('challenge', { client_id: MFA_APP, continuation_token: await mfaToken() })
    ).json() as Json;
    const code = ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!.code;
    const redeem = () =>
      post('token', {
        client_id: MFA_APP,
        continuation_token: ch.continuation_token as string,
        grant_type: 'mfa_oob',
        oob: code,
        scope: SCOPE,
      });
    expect((await redeem()).statusCode).toBe(200);
    const replay = await redeem();
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({
      error: 'invalid_grant',
      error_codes: [50181],
      suberror: 'invalid_oob_value',
    });
  });

  it('challenge without id uses the default method', async () => {
    await start();
    const ch = await post('challenge', {
      client_id: MFA_APP,
      continuation_token: await mfaToken(),
    });
    expect(ch.statusCode, ch.body).toBe(200);
    expect(ch.json()).toMatchObject({ challenge_type: 'oob', challenge_channel: 'email' });
  });

  it('an unknown method id is invalid_request', async () => {
    await start();
    const ch = await post('challenge', {
      client_id: MFA_APP,
      continuation_token: await mfaToken(),
      id: '00000000-0000-4000-8000-000000000000',
    });
    expect(ch.statusCode).toBe(400);
    expect(ch.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('a wrong code is invalid_oob_value and a resend invalidates the earlier code', async () => {
    await start();
    const t = await mfaToken();
    const first = (
      await post('challenge', { client_id: MFA_APP, continuation_token: t })
    ).json() as Json;
    const firstCode = ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!.code;
    const wrong = await post('token', {
      client_id: MFA_APP,
      continuation_token: first.continuation_token as string,
      grant_type: 'mfa_oob',
      oob: '00000000' === firstCode ? '11111111' : '00000000',
      scope: SCOPE,
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ error: 'invalid_grant', suberror: 'invalid_oob_value' });

    const second = (
      await post('challenge', {
        client_id: MFA_APP,
        continuation_token: first.continuation_token as string,
      })
    ).json() as Json;
    const secondCode = ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!.code;
    const stale = await post('token', {
      client_id: MFA_APP,
      continuation_token: second.continuation_token as string,
      grant_type: 'mfa_oob',
      oob: firstCode,
      scope: SCOPE,
    });
    if (firstCode !== secondCode) expect(stale.statusCode).toBe(400);
    const ok = await post('token', {
      client_id: MFA_APP,
      continuation_token: second.continuation_token as string,
      grant_type: 'mfa_oob',
      oob: secondCode,
      scope: SCOPE,
    });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('fails closed at /token when MFA applies but initiate did not take it into account', async () => {
    await start(null);
    const init = (await initiate()).json() as Json;
    const ch = (
      await post('challenge', {
        client_id: MFA_APP,
        continuation_token: init.continuation_token as string,
      })
    ).json() as Json;
    // The user flow now requires MFA (as if it was switched on after `initiate`).
    const flow = ctx.config.directory!.userFlows[0]! as { mfa?: unknown };
    flow.mfa = { required: true, methods: ['email'] };
    const res = await post('token', {
      client_id: MFA_APP,
      continuation_token: ch.continuation_token as string,
      grant_type: 'password',
      password: MFA_PASSWORD,
      scope: SCOPE,
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as Json;
    expect(body).toMatchObject({ error: 'invalid_grant', error_codes: [50076] });
    expect(body.access_token).toBeUndefined();
    expect(body.suberror).toBeUndefined();
  });

  it('answers mfa_required at /token when the capability was advertised and MFA is switched on later', async () => {
    await start(null);
    const init = (await initiate({ capabilities: 'mfa_required' })).json() as Json;
    const ch = (
      await post('challenge', {
        client_id: MFA_APP,
        continuation_token: init.continuation_token as string,
      })
    ).json() as Json;
    (ctx.config.directory!.userFlows[0]! as { mfa?: unknown }).mfa = {
      required: true,
      methods: ['email'],
    };
    const res = await post('token', {
      client_id: MFA_APP,
      continuation_token: ch.continuation_token as string,
      grant_type: 'password',
      password: MFA_PASSWORD,
      scope: SCOPE,
    });
    expect(res.json()).toMatchObject({ error: 'invalid_grant', suberror: 'mfa_required' });
  });

  it('refuses a step mfa or mfa_oob token at the password and oob grants', async () => {
    await start();
    const mfaT = await mfaToken();
    const challenged = (
      await post('challenge', { client_id: MFA_APP, continuation_token: mfaT })
    ).json() as Json;
    const code = ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!.code;
    for (const [token, grant, fields] of [
      [mfaT, 'password', { password: MFA_PASSWORD }],
      [challenged.continuation_token as string, 'password', { password: MFA_PASSWORD }],
      [mfaT, 'oob', { oob: code }],
      [challenged.continuation_token as string, 'oob', { oob: code }],
    ] as const) {
      const res = await post('token', {
        client_id: MFA_APP,
        continuation_token: token,
        grant_type: grant,
        scope: SCOPE,
        ...fields,
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as Json).access_token).toBeUndefined();
    }
  });

  it('a first-factor token cannot be redeemed with mfa_oob', async () => {
    await start();
    const init = (await initiate({ capabilities: 'mfa_required' })).json() as Json;
    const res = await post('token', {
      client_id: MFA_APP,
      continuation_token: init.continuation_token as string,
      grant_type: 'mfa_oob',
      oob: '12345678',
      scope: SCOPE,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('/introspect refuses a token that is not at the MFA step', async () => {
    await start();
    const init = (await initiate({ capabilities: 'mfa_required' })).json() as Json;
    const res = await introspect(init.continuation_token as string);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('without the mfa_required capability, initiate answers redirect with a reason', async () => {
    await start();
    for (const caps of [undefined, 'registration_required']) {
      const res = await initiate(caps ? { capabilities: caps } : {});
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        challenge_type: 'redirect',
        redirect_reason: 'Client is missing mfa_required capability',
      });
    }
  });

  it('an unknown capability is invalid_request', async () => {
    await start();
    const res = await initiate({ capabilities: 'mfa_required bogus' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_request', error_codes: [90100] });
  });

  it('an app without MFA signs in directly, with or without the capability', async () => {
    await start();
    for (const clientId of [PLAIN_APP]) {
      const init = await initiate({ capabilities: 'mfa_required' }, clientId);
      expect(init.json()).toHaveProperty('continuation_token');
    }
    await ctx.close();
    await start(null);
    const res = await passwordStep('mfa_required');
    expect(res.statusCode, res.body).toBe(200);
    expect(decodeJwt((res.json() as { id_token: string }).id_token).amr).toBeUndefined();
    await ctx.close();
    await start({ required: false });
    expect((await passwordStep(undefined)).statusCode).toBe(200);
  });
});
