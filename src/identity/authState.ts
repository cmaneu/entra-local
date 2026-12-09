import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * Signed transient state used to carry the original authorize request across the interactive
 * sign-in POST. The validated authorize params are serialized to JSON and HMAC-SHA256 signed with a
 * per-process ephemeral key, so a tampered hidden field (e.g. a swapped `redirect_uri`) is rejected
 * before any redirect. The token is short-lived and only meaningful within one running instance —
 * the GET (render) and POST (submit) happen on the same emulator process.
 *
 * Defense-in-depth only: the POST handler ALSO re-validates `client_id`/`redirect_uri` against the
 * store, so a forged state can never produce a redirect to an unregistered URI.
 */

/** The authorize params preserved across sign-in (already validated at render time). */
export interface AuthorizeState {
  clientId: string;
  redirectUri: string;
  scope: string;
  responseMode: 'query' | 'fragment' | 'form_post';
  state?: string;
  nonce?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  /** `max_age` of the request (seconds): the ID token then carries `auth_time`. */
  maxAge?: number;
  resource: string | null;
  scopes: string[];
}

export interface AuthStateSigner {
  sign(state: AuthorizeState): string;
  verify(token: string): AuthorizeState | undefined;
}

/** A generic signed-state signer over an arbitrary JSON-serializable snapshot type `T`. */
export interface SignedStateSigner<T> {
  sign(state: T): string;
  verify(token: string): T | undefined;
}

/**
 * Create a generic HMAC-signed-state signer bound to a fresh per-process key. The snapshot is
 * JSON-serialized, base64url-encoded and HMAC-SHA256 signed (`payload.sig`); `verify` rejects a
 * tampered payload in constant time. Used by `/authorize` (#6, `T = AuthorizeState`) and the device
 * approval flow (#15, `T = DeviceApprovalState`).
 */
export function createSignedStateSigner<T>(key: Buffer = randomBytes(32)): SignedStateSigner<T> {
  const mac = (payload: string): Buffer => createHmac('sha256', key).update(payload).digest();

  return {
    sign(state: T) {
      const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
      const sig = mac(payload).toString('base64url');
      return `${payload}.${sig}`;
    },
    verify(token: string): T | undefined {
      const dot = token.indexOf('.');
      if (dot <= 0) return undefined;
      const payload = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      let expected: Buffer;
      let provided: Buffer;
      try {
        expected = mac(payload);
        provided = Buffer.from(sig, 'base64url');
      } catch {
        return undefined;
      }
      if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
        return undefined;
      }
      try {
        return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
      } catch {
        return undefined;
      }
    },
  };
}

/** Create a state signer for the `/authorize` flow (`T = AuthorizeState`). */
export function createAuthStateSigner(key: Buffer = randomBytes(32)): AuthStateSigner {
  return createSignedStateSigner<AuthorizeState>(key);
}

/** An opaque, encrypted-and-authenticated state codec over a JSON object snapshot `T`. */
export interface SealedStateCodec<T> {
  seal(state: T): string;
  /** `undefined` for anything that is not a token this codec sealed (tampered, truncated, other key). */
  open(token: string): T | undefined;
}

const SEAL_IV_BYTES = 12;
const SEAL_TAG_BYTES = 16;
const SEAL_HEADER_BYTES = SEAL_IV_BYTES + SEAL_TAG_BYTES;

/**
 * Create a sealed-state codec: AES-256-GCM with a random 12-byte IV and `aad` as additional
 * authenticated data; the token is `base64url(iv ‖ tag ‖ ciphertext)`. Unlike
 * {@link createSignedStateSigner} the payload is not readable by the holder of the token. Used by
 * the native-authentication continuation tokens.
 */
export function createSealedStateCodec<T>(
  key: Buffer = randomBytes(32),
  aad = 'entra-local/sealed-state/v1',
): SealedStateCodec<T> {
  const aadBuf = Buffer.from(aad, 'utf8');
  return {
    seal(state: T): string {
      const iv = randomBytes(SEAL_IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aadBuf);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(state), 'utf8'),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
    },
    open(token: string): T | undefined {
      const raw = Buffer.from(token, 'base64url');
      if (raw.length < SEAL_HEADER_BYTES + 1) return undefined;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, SEAL_IV_BYTES));
        decipher.setAAD(aadBuf);
        decipher.setAuthTag(raw.subarray(SEAL_IV_BYTES, SEAL_HEADER_BYTES));
        const plain = Buffer.concat([
          decipher.update(raw.subarray(SEAL_HEADER_BYTES)),
          decipher.final(),
        ]).toString('utf8');
        const parsed: unknown = JSON.parse(plain);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return undefined;
        }
        return parsed as T;
      } catch {
        return undefined;
      }
    },
  };
}
