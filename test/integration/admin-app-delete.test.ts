import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/store/hashing.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Deleting an app through the admin API must also remove the grants issued to that app
 * (authorization codes, refresh tokens, device codes). Those tables reference
 * `app_registrations(app_id)` without ON DELETE CASCADE, so a plain `DELETE FROM app_registrations`
 * fails with a foreign-key violation once the app has issued any grant.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = SEED.appSpaId;
const OTHER = SEED.appSpaFrontId;
const SCOPE = `openid profile offline_access api://${SPA}/${SEED.spaScopeValue}`;
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

/** Drive the interactive sign-in for `userId` and return the issued authorization code. */
async function signIn(app: TestApp, userId: string): Promise<string> {
  const page = await app.inject({
    method: 'GET',
    url:
      `${AUTHORIZE_PATH}?` +
      new URLSearchParams({
        client_id: SPA,
        response_type: 'code',
        redirect_uri: SEED.spaRedirectUri,
        scope: SCOPE,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
      }).toString(),
  });
  const m = /name="__el_state" value="([^"]*)"/.exec(page.body);
  if (!m) throw new Error('signed state not found in sign-in page');
  const state = m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
  const submit = await app.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: form({ __el_state: state, __el_user: userId }),
  });
  expect(submit.statusCode).toBe(302);
  return new URL(submit.headers.location as string).searchParams.get('code') ?? '';
}

describe('DELETE /admin/api/apps/:id with issued grants', () => {
  it('removes the app together with its codes, refresh tokens and device codes', async () => {
    ctx = await buildTestApp();
    const userId = SEED.userAliceId;

    const redeemedCode = await signIn(ctx, userId);
    const redeem = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: form({
        grant_type: 'authorization_code',
        client_id: SPA,
        code: redeemedCode,
        code_verifier: VERIFIER,
        redirect_uri: SEED.spaRedirectUri,
      }),
    });
    expect(redeem.statusCode).toBe(200);
    const refreshToken = (redeem.json() as { refresh_token: string }).refresh_token;
    expect(refreshToken).toBeTruthy();
    const pendingCode = await signIn(ctx, userId);

    const device = await ctx.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/devicecode`,
      headers: FORM_HEADERS,
      payload: form({ client_id: SPA, scope: 'openid' }),
    });
    const userCode = (device.json() as { user_code: string }).user_code;
    expect(ctx.app.store.deviceCodes.approve(userCode, userId)).toBeDefined();

    // Grants of the same user on a different app must survive: a refresh token (from a redeemed
    // device code, which the redemption consumes) and an approved, not yet redeemed device code.
    const otherDeviceCodeFor = async (): Promise<{ user_code: string; device_code: string }> => {
      const res = await ctx.inject({
        method: 'POST',
        url: `/${T}/oauth2/v2.0/devicecode`,
        headers: FORM_HEADERS,
        payload: form({ client_id: OTHER, scope: 'openid offline_access' }),
      });
      expect(res.statusCode, res.body).toBe(200);
      const codes = res.json() as { user_code: string; device_code: string };
      expect(ctx.app.store.deviceCodes.approve(codes.user_code, userId)).toBeDefined();
      return codes;
    };
    const redeemedOther = await otherDeviceCodeFor();
    const otherToken = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: OTHER,
        device_code: redeemedOther.device_code,
      }),
    });
    expect(otherToken.statusCode, otherToken.body).toBe(200);
    const otherRefreshToken = (otherToken.json() as { refresh_token: string }).refresh_token;
    expect(otherRefreshToken).toBeTruthy();
    const otherUserCode = (await otherDeviceCodeFor()).user_code;

    expect(ctx.app.store.authCodes.getByCode(redeemedCode)).toBeDefined();
    expect(ctx.app.store.authCodes.getByCode(pendingCode)).toBeDefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(refreshToken))).toBeDefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(userCode)).toBeDefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(otherUserCode)).toBeDefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(otherRefreshToken))).toBeDefined();

    const del = await ctx.inject({ method: 'DELETE', url: `/admin/api/apps/${SPA}` });
    expect(del.statusCode, del.body).toBe(204);

    const gone = await ctx.inject({ method: 'GET', url: `/admin/api/apps/${SPA}` });
    expect(gone.statusCode).toBe(404);
    expect(ctx.app.store.apps.getByAppId(SPA)).toBeUndefined();
    expect(ctx.app.store.authCodes.getByCode(redeemedCode)).toBeUndefined();
    expect(ctx.app.store.authCodes.getByCode(pendingCode)).toBeUndefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(refreshToken))).toBeUndefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(userCode)).toBeUndefined();

    // The user and the user's grants on the other app are untouched.
    expect(ctx.app.store.users.getById(userId)).toBeDefined();
    expect(ctx.app.store.apps.getByAppId(OTHER)).toBeDefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(otherUserCode)).toBeDefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(otherRefreshToken))).toBeDefined();
  });
});
