import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseDirectory, type ResolvedDirectory } from '../../src/config/directoryFile.js';

/** The apps and users of `entra-local.directory.example.json` that the MFA tests use. */
export const MFA_APP = 'cccccccc-1111-0000-0000-000000000002';
export const MFA_REDIRECT = 'http://localhost:5173';
/** In no user flow: never asked for MFA. */
export const PLAIN_APP = 'cccccccc-1111-0000-0000-000000000003';
export const MFA_USER = 'ada@example.dev';
export const MFA_PASSWORD = 'Password1!';

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

/** The example directory with `mfa` set on its only user flow (the flow of {@link MFA_APP}). */
export function mfaDirectory(mfa: unknown = { required: true }): ResolvedDirectory {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: { mfa?: unknown }[];
  };
  if (mfa !== null) doc.userFlows[0]!.mfa = mfa;
  return parseDirectory(doc, 'test-directory.json');
}
