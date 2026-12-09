import { GUID_RE, type Config } from '../../config/schema.js';
import type { Store } from '../../store/store.js';
import type { AppRegistration } from '../../store/types.js';
import type { TokenService } from '../../tokens/service.js';
import { field, type Body } from '../clientAuth.js';
import type { AttributeCollectionCallout } from '../attributeCollectionCallout.js';
import type { CodeDelivery } from '../codeDelivery.js';
import type { ContinuationTokens } from './continuationToken.js';
import type { LatestCodes } from './latestCode.js';
import {
  confidentialClient,
  invalidClientId,
  unknownClient,
  type NativeErrorPreset,
} from './errors.js';

/** Everything the native-authentication handlers need, built once in `registerNativeAuth`. */
export interface NativeAuthContext {
  store: Store;
  config: Config;
  tokenService: TokenService;
  codeDelivery: CodeDelivery;
  /** The attribute collection callouts of the sign-up; `undefined` unless configured. */
  attributeCollection?: AttributeCollectionCallout | undefined;
  tokens: ContinuationTokens;
  /** The newest one-time code of each flow (a resend replaces the earlier one). */
  latestCodes: LatestCodes;
  /** Epoch ms. */
  now: () => number;
}

/**
 * Resolve the calling application from the request body: a missing, empty or malformed
 * `client_id` is invalid, an unknown one unauthorized. Native authentication is for public
 * clients: a confidential client is refused, and a `client_secret` sent by a public client is
 * ignored (deliberately not `authenticateClient`, which rejects it).
 */
export function resolveNativeClient(
  store: Store,
  config: Config,
  body: Body,
): { app: AppRegistration } | { failure: NativeErrorPreset } {
  const clientId = field(body, 'client_id');
  if (!clientId || !GUID_RE.test(clientId)) return { failure: invalidClientId() };
  const app = store.apps.getByAppId(clientId);
  if (!app) return { failure: unknownClient(clientId, config.tenantId) };
  if (app.isConfidential) return { failure: confidentialClient() };
  return { app };
}
