import type { AppRegistration } from '../../store/types.js';
import { FilterError } from '../filter.js';

/**
 * A small, strict `$filter` for `GET /applications` and `GET /servicePrincipals`: clauses joined by
 * `and`, each `<prop> eq '<value>'` or `startswith(<prop>,'<value>')`, for `id`, `appId` and
 * `displayName`. Strings use single quotes (`''` escapes a quote); comparison ignores case.
 * Anything else is a {@link FilterError} (`unsupported` for a valid OData construct outside this
 * subset, `syntax` for malformed text), mapped to `400` by the caller.
 */

const STRING = String.raw`'((?:[^']|'')*)'`;
const EQ = new RegExp(String.raw`^(\w+)\s+eq\s+${STRING}\s*`, 'i');
const STARTS_WITH = new RegExp(String.raw`^startswith\(\s*(\w+)\s*,\s*${STRING}\s*\)\s*`, 'i');
const AND = /^and\s+/i;
const PROPS = new Set(['id', 'appid', 'displayname']);

export type AppPredicate = (app: AppRegistration) => boolean;

export function parseAppFilter(
  text: string,
  objectId: (app: AppRegistration) => string,
): AppPredicate {
  const value = (prop: string, app: AppRegistration): string =>
    prop === 'id' ? objectId(app) : prop === 'appid' ? app.appId : app.displayName;
  const clauses: AppPredicate[] = [];
  let rest = text.trim();
  if (rest === '') throw new FilterError('syntax', 'the filter is empty');
  for (;;) {
    const m = EQ.exec(rest) ?? STARTS_WITH.exec(rest);
    if (!m) {
      const unsupported =
        /^\w+\s+(ne|gt|ge|lt|le|in|has)\s|^(not|contains|endswith)\b|\bor\s/i.test(rest);
      throw new FilterError(unsupported ? 'unsupported' : 'syntax', `cannot parse '${rest}'`);
    }
    const prop = (m[1] as string).toLowerCase();
    if (!PROPS.has(prop)) throw new FilterError('unsupported', `property '${m[1]}'`);
    const literal = (m[2] as string).replaceAll("''", "'").toLowerCase();
    const starts = m[0].toLowerCase().startsWith('startswith');
    clauses.push((app) => {
      const actual = value(prop, app).toLowerCase();
      return starts ? actual.startsWith(literal) : actual === literal;
    });
    rest = rest.slice(m[0].length);
    if (rest === '') break;
    const and = AND.exec(rest);
    if (!and) throw new FilterError(/^or\b/i.test(rest) ? 'unsupported' : 'syntax', `at '${rest}'`);
    rest = rest.slice(and[0].length);
  }
  return (app) => clauses.every((c) => c(app));
}
