import { CONTINUATION_TTL_MS } from './continuationToken.js';

/**
 * The newest one-time code of each native-authentication flow, so that a resend invalidates the
 * code sent before it (Entra accepts only the latest code). Continuation tokens are stateless and
 * sealed, so this is the one piece of server-side state of the native flows: a bounded in-memory map
 * from a flow id (minted at the start of a sign-in, sign-up or reset and carried in every token of
 * it) to the hash of the code that flow accepts. It is lost on a restart, like the tokens
 * themselves, and fails open: a flow with no live record accepts its code. A code that was accepted
 * is consumed: its flow then accepts no code until a resend remembers a new one.
 */

/** Most flows remembered at once; the oldest records are dropped first. */
export const LATEST_CODE_MAX_FLOWS = 10_000;

export interface LatestCodes {
  /**
   * Make `codeHash` the only code `flowId` accepts (a resend replaces the earlier one); call it
   * once the code was delivered.
   */
  remember(flowId: string, codeHash: string): void;
  /**
   * Mark the code of `flowId` as used: it is accepted no more, even by a flow that has no record
   * (a restart lost it). Call it when a code was accepted; a resend makes a new code valid again.
   */
  consume(flowId: string): void;
  /**
   * false when `flowId` has a live record with a different code, or one that was consumed; true
   * when no live record exists.
   */
  isLatest(flowId: string, codeHash: string): boolean;
  readonly size: number;
}

interface LatestRecord {
  /** The accepted code's hash; `null` once that code was consumed. */
  codeHash: string | null;
  /** Epoch ms after which the record is dead (no token it governs can still be open). */
  exp: number;
}

export function createLatestCodes(
  opts: {
    now?: () => number;
    ttlMs?: number;
    maxFlows?: number;
  } = {},
): LatestCodes {
  const now = opts.now ?? ((): number => Date.now());
  const ttlMs = opts.ttlMs ?? CONTINUATION_TTL_MS;
  const maxFlows = opts.maxFlows ?? LATEST_CODE_MAX_FLOWS;
  // Insertion order is write order (`remember` deletes before it sets), so the oldest come first.
  const records = new Map<string, LatestRecord>();

  const write = (flowId: string, codeHash: string | null): void => {
    const t = now();
    records.delete(flowId);
    records.set(flowId, { codeHash, exp: t + ttlMs });
    for (const [id, record] of records) {
      if (records.size <= maxFlows && record.exp >= t) break;
      records.delete(id);
    }
  };

  return {
    remember(flowId, codeHash) {
      write(flowId, codeHash);
    },
    consume(flowId) {
      write(flowId, null);
    },
    isLatest(flowId, codeHash) {
      const record = records.get(flowId);
      if (record === undefined || now() > record.exp) return true;
      return record.codeHash === codeHash;
    },
    get size() {
      return records.size;
    },
  };
}
