import { describe, expect, it } from 'vitest';
import {
  extensionClaimNames,
  isSupportedOptionalClaim,
  resolveOptionalClaims,
} from '../../src/tokens/tokenConfig.js';
import type { User } from '../../src/store/types.js';

const DIRECTORY = {
  extensionAppId: 'dddddddd-1111-0000-0000-000000000001',
  customAttributes: [{ name: 'Company' }, { name: 'LoyaltyPoints' }, { name: 'AcceptedTerms' }],
};
const COMPANY = 'extension_dddddddd111100000000000000000001_Company';
const POINTS = 'extension_dddddddd111100000000000000000001_LoyaltyPoints';
const TERMS = 'extension_dddddddd111100000000000000000001_AcceptedTerms';

const user = (customAttributes: User['customAttributes']): User =>
  ({ customAttributes, mail: 'a@b.dev' }) as unknown as User;

describe('extension attributes as optional claims', () => {
  it('supports a declared attribute for both token kinds, nothing without a directory', () => {
    for (const kind of ['idToken', 'accessToken'] as const) {
      expect(isSupportedOptionalClaim(kind, COMPANY, DIRECTORY)).toBe(true);
      expect(isSupportedOptionalClaim(kind, COMPANY.toLowerCase(), DIRECTORY)).toBe(true);
      expect(isSupportedOptionalClaim(kind, COMPANY)).toBe(false);
      expect(
        isSupportedOptionalClaim(
          kind,
          'extension_dddddddd111100000000000000000001_Nope',
          DIRECTORY,
        ),
      ).toBe(false);
      expect(
        isSupportedOptionalClaim(
          kind,
          'extension_eeeeeeee111100000000000000000001_Company',
          DIRECTORY,
        ),
      ).toBe(false);
    }
  });

  it('lists the wire names of declared attributes', () => {
    expect(extensionClaimNames(DIRECTORY)).toEqual([COMPANY, POINTS, TERMS]);
    expect(extensionClaimNames(undefined)).toEqual([]);
  });

  it('emits string, int and boolean values with their JSON types, only when set', () => {
    const entries = [{ name: COMPANY }, { name: POINTS }, { name: TERMS.toLowerCase() }];
    const r = resolveOptionalClaims(
      'accessToken',
      { idToken: [], accessToken: entries },
      {
        user: user({ Company: 'Acme', LoyaltyPoints: 7, AcceptedTerms: false }),
        now: 1,
        directory: DIRECTORY,
      },
    );
    expect(r.unsupported).toEqual([]);
    expect(r.claims).toEqual({ [COMPANY]: 'Acme', [POINTS]: 7, [TERMS]: false });

    const empty = resolveOptionalClaims(
      'idToken',
      { idToken: entries, accessToken: [] },
      { user: user({}), now: 1, directory: DIRECTORY },
    );
    expect(empty.claims).toEqual({});
  });

  it('reports an extension claim as unsupported when the directory does not declare it', () => {
    const r = resolveOptionalClaims(
      'idToken',
      { idToken: [{ name: COMPANY }], accessToken: [] },
      { user: user({ Company: 'Acme' }), now: 1 },
    );
    expect(r.unsupported).toEqual([COMPANY]);
    expect(r.claims).toEqual({});
  });
});
