import { randomUUID } from 'node:crypto';

/**
 * Verification-code delivery seam. Every one-time code the emulator issues (hosted sign-up and
 * password reset, native-authentication sign-in) goes through {@link CodeDelivery.deliverCode}, which
 * awaits a pluggable {@link CodeSender}. The default sender "delivers" nothing: the code is logged
 * and kept in an in-memory outbox (read at `GET /admin/api/outbox`), never persisted.
 */

export type OtpRequestType = 'signIn' | 'signUp' | 'passwordReset';

export interface CodeDeliveryRequest {
  requestType: OtpRequestType;
  channel: 'email';
  to: string;
  code: string;
  clientId: string;
  surface: 'native' | 'hosted';
  /** Primary language tag of the request (`Accept-Language`), when known. */
  locale?: string;
  correlationId?: string;
  /** Client IP of the request, when known (hosted and native pass it). */
  clientIp?: string;
}

/** `errorCode`: the custom-extension error code (1003xxx) when a callout sender failed. */
export type CodeDeliveryResult =
  | { delivered: true }
  | { delivered: false; reason: string; errorCode?: number };

/** A pluggable transport for verification codes. */
export interface CodeSender {
  send(req: CodeDeliveryRequest): Promise<CodeDeliveryResult>;
}

export interface OutboxEntry {
  id: string;
  createdAt: string;
  requestType: OtpRequestType;
  channel: 'email';
  to: string;
  code: string;
  clientId: string;
  surface: 'native' | 'hosted';
}

export interface CodeDelivery {
  /** Hand the code to the sender; logs and records it in the outbox only when delivered. */
  deliverCode(req: CodeDeliveryRequest): Promise<CodeDeliveryResult>;
  /** Newest first; `to` matches case-insensitively and exactly. */
  outbox(filter?: { to?: string }): OutboxEntry[];
}

/** The default sender: always succeeds (the code is only logged and put in the outbox). */
export const simulatedSender: CodeSender = {
  send: () => Promise.resolve({ delivered: true }),
};

const DEFAULT_OUTBOX_SIZE = 100;

export function createCodeDelivery(opts: {
  log: (message: string) => void;
  /** Warning sink for a sender that throws. */
  warn?: (message: string) => void;
  sender?: CodeSender;
  outboxSize?: number;
  now?: () => number;
}): CodeDelivery {
  const sender = opts.sender ?? simulatedSender;
  const size = opts.outboxSize ?? DEFAULT_OUTBOX_SIZE;
  const now = opts.now ?? ((): number => Date.now());
  // Oldest first internally; reversed on read.
  const entries: OutboxEntry[] = [];

  return {
    async deliverCode(req) {
      let result: CodeDeliveryResult;
      try {
        result = await sender.send(req);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        opts.warn?.(`Code delivery failed for ${req.to}: ${reason}`);
        return { delivered: false, reason };
      }
      if (!result.delivered) return result;
      opts.log(
        `[simulated e-mail] verification code for ${req.to}: ${req.code} (${req.requestType}, client ${req.clientId})`,
      );
      entries.push({
        id: randomUUID(),
        createdAt: new Date(now()).toISOString(),
        requestType: req.requestType,
        channel: req.channel,
        to: req.to,
        code: req.code,
        clientId: req.clientId,
        surface: req.surface,
      });
      while (entries.length > size) entries.shift();
      return result;
    },
    outbox(filter) {
      const to = filter?.to?.toLowerCase();
      const out =
        to === undefined ? [...entries] : entries.filter((e) => e.to.toLowerCase() === to);
      return out.reverse();
    },
  };
}

/** First language tag of an `Accept-Language` header (`fr-FR,fr;q=0.9` → `fr-FR`), if any. */
export function primaryLanguageTag(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const tag = raw.split(',')[0]?.split(';')[0]?.trim();
  return tag && tag !== '*' ? tag : undefined;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Verification-code delivery seam + in-memory outbox. */
    codeDelivery: CodeDelivery;
  }
}
