import type { Config } from '../config/schema.js';
import type { AccessTokenVersion, AppRegistration } from '../store/types.js';

/**
 * `true` when the emulator is acting as an External ID (CIAM) tenant. Two explicit signals, either
 * is enough: the configured issuer host ends in `.ciamlogin.com`, or the directory file declares
 * user flows. A plain Entra ID tenant has neither, so the plain behaviour is the default.
 */
export function isExternalIdDirectory(config: Pick<Config, 'issuer' | 'directory'>): boolean {
  if ((config.directory?.userFlows.length ?? 0) > 0) return true;
  try {
    return new URL(config.issuer).hostname.toLowerCase().endsWith('.ciamlogin.com');
  } catch {
    return false;
  }
}

/**
 * The access-token version that applies to a resource app: its own `requestedAccessTokenVersion`
 * when set, else 2 in an External ID directory (those tokens always use the GUID audience), else
 * `null` meaning "not set" (the requested resource identifier is the audience, as before).
 */
export function effectiveAccessTokenVersion(
  app: Pick<AppRegistration, 'requestedAccessTokenVersion'>,
  config: Pick<Config, 'issuer' | 'directory'>,
): AccessTokenVersion | null {
  if (app.requestedAccessTokenVersion !== null) return app.requestedAccessTokenVersion;
  return isExternalIdDirectory(config) ? 2 : null;
}
