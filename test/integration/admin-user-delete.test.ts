import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/store/hashing.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Deleting a user through the admin API must also remove the grants issued to that user
 * (authorization codes, refresh tokens, approved device codes). `authorization_codes.user_id` and
 * `refresh_tokens.user_id` reference `users(id)` without ON DELETE CASCADE, so a plain
 * `DELETE FROM users` fails with a foreign-key violation once the user has signed in.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = SEED.appSpaId;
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

describe('DELETE /admin/api/users/:id with issued grants', () => {
  it('removes the user together with their codes, refresh tokens and device codes', async () => {
    ctx = await buildTestApp();
    const userId = SEED.userAliceId;

    // A redeemed code (-> refresh token, consumed code row) and a second, still-unredeemed code.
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

    // An approved device code bound to the user.
    const device = await ctx.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/devicecode`,
      headers: FORM_HEADERS,
      payload: form({ client_id: SPA, scope: 'openid' }),
    });
    const userCode = (device.json() as { user_code: string }).user_code;
    expect(ctx.app.store.deviceCodes.approve(userCode, userId)).toBeDefined();

    // Guard: the rows exist before the delete, so the after-delete checks are meaningful.
    expect(ctx.app.store.authCodes.getByCode(redeemedCode)).toBeDefined();
    expect(ctx.app.store.authCodes.getByCode(pendingCode)).toBeDefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(refreshToken))).toBeDefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(userCode)).toBeDefined();

    const del = await ctx.inject({ method: 'DELETE', url: `/admin/api/users/${userId}` });
    expect(del.statusCode, del.body).toBe(204);

    const gone = await ctx.inject({ method: 'GET', url: `/admin/api/users/${userId}` });
    expect(gone.statusCode).toBe(404);
    expect(ctx.app.store.users.getById(userId)).toBeUndefined();
    expect(ctx.app.store.authCodes.getByCode(redeemedCode)).toBeUndefined();
    expect(ctx.app.store.authCodes.getByCode(pendingCode)).toBeUndefined();
    expect(ctx.app.store.refreshTokens.getByHash(sha256(refreshToken))).toBeUndefined();
    expect(ctx.app.store.deviceCodes.getByUserCode(userCode)).toBeUndefined();

    const refresh = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: form({
        grant_type: 'refresh_token',
        client_id: SPA,
        refresh_token: refreshToken,
        scope: SCOPE,
      }),
    });
    expect(refresh.statusCode).toBe(400);
    expect((refresh.json() as { error: string }).error).toBe('invalid_grant');
  });
});
