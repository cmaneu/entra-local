import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXT_LOGIN,
  appOnlyToken,
  bootWritesApp,
  graphCall,
  userBody,
  type WritesApp,
} from '../helpers/graphWrites.js';

/** `GET /users?$filter=` through the real routes (`/graph/v1.0` and the compat `/v1.0` alias). */

const USERS = '/graph/v1.0/users';

let ctx: WritesApp;
let token: string;

beforeEach(async () => {
  ctx = await bootWritesApp();
  token = await appOnlyToken(ctx.app);
});
afterEach(async () => {
  await ctx?.close();
});

const get = (url: string) => graphCall(ctx.app, 'GET', url, token);
const q = (filter: string): string => `${USERS}?$filter=${encodeURIComponent(filter)}`;

async function create(login: string, overrides: Record<string, unknown> = {}) {
  const res = await graphCall(ctx.app, 'POST', USERS, token, userBody(login, overrides));
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string };
}

interface Collection {
  value: { id: string; mail: string | null }[];
  '@odata.nextLink'?: string;
}

describe('GET /users?$filter', () => {
  it('identity lookup returns exactly the matching user', async () => {
    const sam = await create('Sam');
    await create('Other');
    const res = await get(
      q(
        "identities/any(c:c/issuerAssignedId eq 'sam@example.dev' and c/issuer eq 'contoso.example')",
      ),
    );
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as Collection).value.map((u) => u.id)).toEqual([sam.id]);

    const wrongIssuer = await get(
      q(
        "identities/any(c:c/issuerAssignedId eq 'sam@example.dev' and c/issuer eq 'other.example')",
      ),
    );
    expect((wrongIssuer.json() as Collection).value).toEqual([]);
  });

  it('returns an empty value for no match', async () => {
    const res = await get(q("mail eq 'nobody@example.dev'"));
    expect(res.statusCode).toBe(200);
    expect((res.json() as Collection).value).toEqual([]);
  });

  it('filters on properties, extensions and startswith', async () => {
    const sam = await create('Sam');
    await create('Pat');
    const byMail = await get(q("mail eq 'SAM@example.dev'"));
    expect((byMail.json() as Collection).value.map((u) => u.id)).toEqual([sam.id]);
    const byExt = await get(q(`${EXT_LOGIN} eq 'Sam'`));
    expect((byExt.json() as Collection).value.map((u) => u.id)).toEqual([sam.id]);
    const starts = await get(q("startswith(displayName,'user p')"));
    expect((starts.json() as Collection).value).toHaveLength(1);
    const enabled = await get(q('accountEnabled eq true'));
    expect((enabled.json() as Collection).value.length).toBe(3);
  });

  it('answers 400 for unsupported and malformed filters in the Graph error shape', async () => {
    const unsupported = await get(q("jobTitle eq 'x'"));
    expect(unsupported.statusCode).toBe(400);
    const body = unsupported.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('Request_UnsupportedQuery');
    expect(body.error.message).toBe('Unsupported Query.');

    const malformed = await get(q("mail eq 'x"));
    expect(malformed.statusCode).toBe(400);
    expect((malformed.json() as { error: { code: string } }).error.code).toBe('BadRequest');
  });

  it('answers 400 Request_UnsupportedQuery for known operators and prototype property names', async () => {
    for (const f of [
      "mail ne 'a'",
      "mail gt 'a'",
      "mail in ('a')",
      "constructor eq 'x'",
      "identities/any(c:c/constructor eq 'x')",
      "startswith(__proto__,'x')",
    ]) {
      const res = await get(q(f));
      expect(res.statusCode, f).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code, f).toBe(
        'Request_UnsupportedQuery',
      );
    }
  });

  it('applies the filter before paging and carries it in the nextLink', async () => {
    for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) await create(n);
    const filter = "startswith(displayName,'User a')";
    const seen: string[] = [];
    let url: string | undefined = `${q(filter)}&$top=2`;
    let pages = 0;
    while (url !== undefined) {
      const res = await get(url.replace(/^https?:\/\/[^/]+/, ''));
      expect(res.statusCode, res.body).toBe(200);
      const page = res.json() as Collection;
      expect(page.value.length).toBeLessThanOrEqual(2);
      seen.push(...page.value.map((u) => u.id));
      url = page['@odata.nextLink'];
      pages += 1;
      if (url !== undefined) expect(decodeURIComponent(url)).toContain(filter);
    }
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
  });

  it('works on the compat /v1.0 alias', async () => {
    const sam = await create('Sam');
    const res = await get(`/v1.0/users?$filter=${encodeURIComponent("mail eq 'sam@example.dev'")}`);
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as Collection).value.map((u) => u.id)).toEqual([sam.id]);
  });
});
