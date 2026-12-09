import { describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import { requiredAttributes, parseAttributesField } from '../../src/identity/nativeAuth/signUp.js';

/** Unit tests for the native sign-up attribute parsing and the `required_attributes` body. */

const EXT = 'dddddddd-1111-0000-0000-000000000001';
const PREFIX = 'extension_dddddddd111100000000000000000001_';

const directory = parseDirectory({
  version: 1,
  tenant: { domain: 'contoso.onmicrosoft.com' },
  extensionAppId: EXT,
  customAttributes: [
    { name: 'Company', dataType: 'string' },
    { name: 'Points', dataType: 'int64' },
    { name: 'Terms', dataType: 'boolean' },
    { name: 'Unused', dataType: 'string' },
  ],
  users: [
    { id: 'aaaaaaaa-1111-0000-0000-000000000001', userPrincipalName: 'a@x.dev', displayName: 'A' },
  ],
  apps: [{ appId: 'cccccccc-1111-0000-0000-000000000001', displayName: 'One' }],
  userFlows: [
    {
      id: 'f1',
      displayName: 'Flow',
      applications: ['cccccccc-1111-0000-0000-000000000001'],
      attributes: ['givenName', 'surname', 'Company', 'Points', 'Terms'],
    },
  ],
});
const config = { directory };
const flow = directory.userFlows[0]!;

const parse = (value: unknown) => parseAttributesField(config, flow, JSON.stringify(value));

describe('parseAttributesField', () => {
  it('accepts built-in and custom wire names and coerces by declared type', () => {
    expect(
      parse({
        givenName: 'Ann',
        surname: 'Lee',
        [`${PREFIX}Company`]: 'Acme',
        [`${PREFIX}Points`]: '42',
        [`${PREFIX}Terms`]: 'true',
      }),
    ).toEqual({
      ok: true,
      values: { givenName: 'Ann', surname: 'Lee', Company: 'Acme', Points: 42, Terms: true },
    });
  });

  it('coerces booleans from JSON booleans and any-case strings', () => {
    for (const [input, expected] of [
      [true, true],
      [false, false],
      ['true', true],
      ['TRUE', true],
      ['False', false],
    ] as const) {
      expect(parse({ [`${PREFIX}Terms`]: input })).toEqual({
        ok: true,
        values: { Terms: expected },
      });
    }
    for (const bad of ['yes', '1', 1, null, 'truee']) {
      expect(parse({ [`${PREFIX}Terms`]: bad })).toEqual({
        ok: false,
        reason: 'invalid',
        invalid: [`${PREFIX}Terms`],
      });
    }
  });

  it('coerces int64 from JSON integers and integer strings only', () => {
    expect(parse({ [`${PREFIX}Points`]: 7 })).toEqual({ ok: true, values: { Points: 7 } });
    expect(parse({ [`${PREFIX}Points`]: '-7' })).toEqual({ ok: true, values: { Points: -7 } });
    for (const bad of [1.5, '1.5', 'abc', ' 7', '7 ', true, null, 2 ** 63, '9223372036854775808']) {
      expect(parse({ [`${PREFIX}Points`]: bad })).toEqual({
        ok: false,
        reason: 'invalid',
        invalid: [`${PREFIX}Points`],
      });
    }
  });

  it('keeps an empty string for boolean and int64 too (missing, not invalid)', () => {
    expect(parse({ [`${PREFIX}Terms`]: '', [`${PREFIX}Points`]: '' })).toEqual({
      ok: true,
      values: { Terms: '', Points: '' },
    });
  });

  it('accepts int64 only as exact safe integers', () => {
    expect(parse({ [`${PREFIX}Points`]: '9007199254740991' })).toEqual({
      ok: true,
      values: { Points: 9007199254740991 },
    });
    expect(parse({ [`${PREFIX}Points`]: '0' })).toEqual({ ok: true, values: { Points: 0 } });
    for (const bad of [
      '9007199254740993',
      '9007199254740992',
      '-9007199254740992',
      9007199254740992,
      '+5',
      '007',
      '-0',
      '00',
    ]) {
      expect(parse({ [`${PREFIX}Points`]: bad })).toEqual({
        ok: false,
        reason: 'invalid',
        invalid: [`${PREFIX}Points`],
      });
    }
  });

  it('requires strings for string attributes', () => {
    expect(parse({ givenName: 7 })).toEqual({
      ok: false,
      reason: 'invalid',
      invalid: ['givenName'],
    });
    expect(parse({ [`${PREFIX}Company`]: true })).toEqual({
      ok: false,
      reason: 'invalid',
      invalid: [`${PREFIX}Company`],
    });
  });

  it('matches the prefix and the built-in names case-insensitively', () => {
    expect(
      parse({ GIVENNAME: 'Ann', Surname: 'Lee', [`${PREFIX.toUpperCase()}COMPANY`]: 'Acme' }),
    ).toEqual({ ok: true, values: { givenName: 'Ann', surname: 'Lee', Company: 'Acme' } });
  });

  it('keeps an empty string (it counts as missing later)', () => {
    expect(parse({ givenName: '' })).toEqual({ ok: true, values: { givenName: '' } });
  });

  it('ignores unknown, unprefixed, foreign-prefixed and not-in-flow names', () => {
    expect(parse({ nope: 'x' })).toEqual({ ok: true, values: {} });
    // Custom attributes must travel by wire name: the short name is not one.
    expect(parse({ Company: 'Acme' })).toEqual({ ok: true, values: {} });
    expect(parse({ extension_other_Company: 'x' })).toEqual({ ok: true, values: {} });
    // Declared in the tenant but not collected by the flow; built-in not collected by the flow.
    expect(parse({ [`${PREFIX}Unused`]: 'x', displayName: 'D' })).toEqual({
      ok: true,
      values: {},
    });
    // Ignored keys do not hide the collected ones.
    expect(parse({ nope: 'x', givenName: 'Ann' })).toEqual({
      ok: true,
      values: { givenName: 'Ann' },
    });
  });

  it('reports every wrong-typed collected name, and a hostile key is just ignored', () => {
    const raw = `{"__proto__":"x","givenName":1,"${PREFIX}Terms":"maybe"}`;
    expect(parseAttributesField(config, flow, raw)).toEqual({
      ok: false,
      reason: 'invalid',
      invalid: ['givenName', `${PREFIX}Terms`],
    });
  });

  it('treats non-JSON and non-object JSON as malformed', () => {
    for (const raw of [
      '',
      'not json',
      '{',
      '[]',
      '[{"givenName":"A"}]',
      'null',
      '7',
      '"text"',
      'true',
    ]) {
      expect(parseAttributesField(config, flow, raw)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('accepts an empty object', () => {
    expect(parseAttributesField(config, flow, '{}')).toEqual({ ok: true, values: {} });
  });
});

describe('requiredAttributes', () => {
  it('lists the missing attributes in flow order with wire names and wire types', () => {
    expect(requiredAttributes(config, flow, ['Terms', 'givenName', 'Points', 'Company'])).toEqual([
      { name: 'givenName', type: 'string', required: true },
      { name: `${PREFIX}Company`, type: 'string', required: true },
      { name: `${PREFIX}Points`, type: 'int', required: true },
      { name: `${PREFIX}Terms`, type: 'boolean', required: true },
    ]);
  });

  it('has no options and ignores names the flow does not collect', () => {
    const [entry] = requiredAttributes(config, flow, ['surname', 'Unused']);
    expect(entry).toEqual({ name: 'surname', type: 'string', required: true });
    expect(Object.keys(entry!)).toEqual(['name', 'type', 'required']);
    expect(requiredAttributes(config, flow, [])).toEqual([]);
  });
});
