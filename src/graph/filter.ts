import type { Config } from '../config/schema.js';
import { parseExtensionName } from '../identity/userFlows.js';
import type { CustomAttributeValue, User, UserIdentity } from '../store/types.js';

/**
 * A small, strict subset of OData `$filter` for `GET /users`:
 *
 * - `identities/any(c:c/issuerAssignedId eq '…' and c/issuer eq '…')` (also `c/signInType`);
 * - `<prop> eq '<value>'` for `id`, `mail`, `userPrincipalName`, `displayName`, `givenName`,
 *   `surname`, `accountEnabled eq true|false` and `extension_<appId>_<Name> eq <literal>`;
 * - `startswith(<prop>,'<value>')` for displayName, mail, userPrincipalName, givenName, surname;
 * - `and` / `or` and parentheses.
 *
 * String literals use single quotes (`''` escapes a quote). String comparisons are case-insensitive,
 * as in Graph. Anything else is rejected with a {@link FilterError}.
 */

/** Why a filter was rejected: malformed text, or well-formed but outside the supported subset. */
export class FilterError extends Error {
  constructor(
    readonly kind: 'syntax' | 'unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'FilterError';
  }
}

/** What a compiled filter is evaluated against. */
export interface FilterSubject {
  user: User;
  /** Lazily loaded sign-in identities of the user. */
  identities: () => UserIdentity[];
}

export type UserFilter = (subject: FilterSubject) => boolean;

type Token =
  | { type: 'lparen' | 'rparen' | 'comma' | 'colon' }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'word'; value: string };

const WORD = /[A-Za-z0-9_./]/;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
    } else if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
    } else if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
    } else if (ch === ':') {
      tokens.push({ type: 'colon' });
      i += 1;
    } else if (ch === "'") {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= text.length) throw new FilterError('syntax', 'Unterminated string literal.');
        const c = text[i] as string;
        if (c === "'") {
          if (text[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      tokens.push({ type: 'string', value });
    } else if (/[0-9-]/.test(ch)) {
      const m = /^-?\d+(\.\d+)?/.exec(text.slice(i));
      if (!m) throw new FilterError('syntax', `Unexpected character '${ch}'.`);
      tokens.push({ type: 'number', value: Number(m[0]) });
      i += m[0].length;
    } else if (WORD.test(ch)) {
      let j = i;
      while (j < text.length && WORD.test(text[j] as string)) j += 1;
      tokens.push({ type: 'word', value: text.slice(i, j) });
      i = j;
    } else {
      throw new FilterError('syntax', `Unexpected character '${ch}'.`);
    }
  }
  return tokens;
}

/** Case-insensitive string equality (Graph compares strings without regard to case). */
function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The value of a `true` / `false` literal (any case), or `undefined` for any other token. */
function booleanLiteral(t: Token): boolean | undefined {
  if (t.type !== 'word' || !/^(true|false)$/i.test(t.value)) return undefined;
  return t.value.toLowerCase() === 'true';
}

type StringProp = 'id' | 'mail' | 'userPrincipalName' | 'displayName' | 'givenName' | 'surname';

// Maps, not object literals: `constructor` / `__proto__` / `toString` must not resolve.
const STRING_PROPS = new Map<string, StringProp>([
  ['id', 'id'],
  ['mail', 'mail'],
  ['userprincipalname', 'userPrincipalName'],
  ['displayname', 'displayName'],
  ['givenname', 'givenName'],
  ['surname', 'surname'],
]);
const STARTSWITH_PROPS = new Set<StringProp>([
  'displayName',
  'mail',
  'userPrincipalName',
  'givenName',
  'surname',
]);

const IDENTITY_PROPS = new Map<string, keyof UserIdentity>([
  ['issuerassignedid', 'issuerAssignedId'],
  ['issuer', 'issuer'],
  ['signintype', 'signInType'],
]);

/** OData operators Graph knows but this subset does not implement (answered as unsupported). */
const UNSUPPORTED_OPERATORS = new Set(['ne', 'gt', 'ge', 'lt', 'le', 'in', 'has', 'not']);

class Parser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly config: Pick<Config, 'directory'>,
  ) {}

  parse(): UserFilter {
    const filter = this.parseOr();
    if (this.pos < this.tokens.length) throw new FilterError('syntax', 'Unexpected token.');
    return filter;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const t = this.tokens[this.pos];
    if (!t) throw new FilterError('syntax', 'Unexpected end of filter.');
    this.pos += 1;
    return t;
  }

  /** Consume the next token when it is the keyword `word`. */
  private acceptKeyword(word: string): boolean {
    const t = this.peek();
    if (t?.type !== 'word' || t.value.toLowerCase() !== word) return false;
    this.pos += 1;
    return true;
  }

  private expect(type: 'lparen' | 'rparen' | 'comma' | 'colon'): void {
    if (this.next().type !== type) throw new FilterError('syntax', 'Unexpected token.');
  }

  /** Expect the `eq` operator; another known OData operator is unsupported, anything else a syntax error. */
  private expectEq(): void {
    const t = this.peek();
    if (t?.type === 'word' && UNSUPPORTED_OPERATORS.has(t.value.toLowerCase())) {
      throw new FilterError('unsupported', `The operator '${t.value}' is not supported.`);
    }
    this.expectKeyword('eq');
  }

  private expectKeyword(word: string): void {
    const t = this.next();
    if (t.type !== 'word' || t.value.toLowerCase() !== word) {
      throw new FilterError('syntax', `Expected '${word}'.`);
    }
  }

  private parseOr(): UserFilter {
    const parts = [this.parseAnd()];
    while (this.acceptKeyword('or')) parts.push(this.parseAnd());
    return parts.length === 1 ? (parts[0] as UserFilter) : (s) => parts.some((p) => p(s));
  }

  private parseAnd(): UserFilter {
    const parts = [this.parseTerm()];
    while (this.acceptKeyword('and')) parts.push(this.parseTerm());
    return parts.length === 1 ? (parts[0] as UserFilter) : (s) => parts.every((p) => p(s));
  }

  private parseTerm(): UserFilter {
    const t = this.next();
    if (t.type === 'lparen') {
      const inner = this.parseOr();
      this.expect('rparen');
      return inner;
    }
    if (t.type !== 'word') throw new FilterError('syntax', 'Expected a property or function.');
    const lower = t.value.toLowerCase();
    if (lower === 'identities/any') return this.parseIdentitiesAny();
    if (lower === 'startswith') return this.parseStartsWith();
    if (lower === 'not') throw new FilterError('unsupported', "'not' is not supported.");
    return this.parseComparison(t.value);
  }

  private parseComparison(name: string): UserFilter {
    if (this.peek()?.type === 'lparen') {
      throw new FilterError('unsupported', `Function '${name}' is not supported.`);
    }
    this.expectEq();
    const lit = this.next();
    const lower = name.toLowerCase();

    const prop = STRING_PROPS.get(lower);
    if (prop !== undefined) {
      if (lit.type !== 'string') throw new FilterError('syntax', `'${name}' compares to a string.`);
      const want = lit.value;
      return ({ user }) => {
        const have = user[prop];
        return have != null && sameText(have, want);
      };
    }
    if (lower === 'accountenabled') {
      const want = booleanLiteral(lit);
      if (want === undefined) {
        throw new FilterError('syntax', "'accountEnabled' compares to true or false.");
      }
      return ({ user }) => user.accountEnabled === want;
    }
    if (lower.startsWith('extension_')) {
      const attr = parseExtensionName(this.config, name);
      if (attr === undefined) {
        throw new FilterError('unsupported', `Unknown extension property '${name}'.`);
      }
      const want: CustomAttributeValue | undefined =
        lit.type === 'string' || lit.type === 'number' ? lit.value : booleanLiteral(lit);
      if (want === undefined) {
        throw new FilterError('syntax', 'Expected a string, number or boolean literal.');
      }
      return ({ user }) => {
        const have = user.customAttributes[attr];
        if (have === undefined) return false;
        if (typeof have === 'string' && typeof want === 'string') return sameText(have, want);
        return have === want;
      };
    }
    throw new FilterError('unsupported', `Filtering on '${name}' is not supported.`);
  }

  private parseStartsWith(): UserFilter {
    this.expect('lparen');
    const nameToken = this.next();
    if (nameToken.type !== 'word') throw new FilterError('syntax', 'Expected a property name.');
    this.expect('comma');
    const lit = this.next();
    if (lit.type !== 'string') throw new FilterError('syntax', 'startswith needs a string.');
    this.expect('rparen');
    const prop = STRING_PROPS.get(nameToken.value.toLowerCase());
    if (prop === undefined || !STARTSWITH_PROPS.has(prop)) {
      throw new FilterError('unsupported', `startswith on '${nameToken.value}' is not supported.`);
    }
    const prefix = lit.value.toLowerCase();
    return ({ user }) => {
      const have = user[prop];
      return have != null && have.toLowerCase().startsWith(prefix);
    };
  }

  /** `identities/any(c:c/issuerAssignedId eq '…' [and c/issuer eq '…'])`. */
  private parseIdentitiesAny(): UserFilter {
    this.expect('lparen');
    const variable = this.next();
    if (variable.type !== 'word') throw new FilterError('syntax', 'Expected a lambda variable.');
    this.expect('colon');
    const prefix = `${variable.value.toLowerCase()}/`;
    const clauses: [keyof UserIdentity, string][] = [];
    do {
      const t = this.next();
      if (t.type !== 'word' || !t.value.toLowerCase().startsWith(prefix)) {
        throw new FilterError('syntax', `Expected a property of '${variable.value}'.`);
      }
      const prop = IDENTITY_PROPS.get(t.value.slice(prefix.length).toLowerCase());
      if (prop === undefined) {
        throw new FilterError('unsupported', `Filtering on '${t.value}' is not supported.`);
      }
      this.expectEq();
      const lit = this.next();
      if (lit.type !== 'string') throw new FilterError('syntax', 'Expected a string literal.');
      clauses.push([prop, lit.value]);
    } while (this.acceptKeyword('and'));
    this.expect('rparen');
    return ({ identities }) =>
      identities().some((identity) => clauses.every(([p, v]) => sameText(identity[p], v)));
  }
}

/**
 * Parse `$filter` text into a predicate. Throws {@link FilterError} for malformed text (`syntax`) or
 * for text outside the supported subset (`unsupported`).
 */
export function parseUserFilter(config: Pick<Config, 'directory'>, text: string): UserFilter {
  const tokens = tokenize(text);
  if (tokens.length === 0) throw new FilterError('syntax', 'The filter is empty.');
  return new Parser(tokens, config).parse();
}
