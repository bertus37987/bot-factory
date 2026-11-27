import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DecisionOption, EscalationRecord } from "@bot-factory/shared";
import type { EscalationChannelHandler, EscalationNotificationPayload } from "../kernel/registries";

export interface TelegramCallbackPayload {
  escalationId: string;
  decision: string;
  nonce: string;
  expiresAt: number;
}

export interface TelegramSignedCallback extends TelegramCallbackPayload {
  signature: string;
}

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramAlertPayload {
  chat_id: string;
  text: string;
  reply_markup: {
    inline_keyboard: TelegramInlineButton[][];
  };
}

export type TelegramVerifyCallbackInput =
  | {
      escalationId: string;
      decision: string;
      nonce: string;
      expiresAt: number;
      signature: string;
    }
  | {
      payload: TelegramCallbackPayload;
      signature: string;
    }
  | {
      callbackData: string;
    };

export type TelegramVerifyRejectReason =
  | "missing_fields"
  | "unknown_callback"
  | "expired"
  | "replayed"
  | "invalid_signature";

export type TelegramVerifyCallbackResult =
  | {
      ok: true;
      escalationId: string;
      decision: string;
      nonce: string;
      expiresAt: number;
    }
  | {
      ok: false;
      reason: TelegramVerifyRejectReason;
      detail: string;
    };

export interface TelegramSendResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  payload: TelegramAlertPayload;
  messageId?: number;
}

export interface TelegramNotifierOptions {
  botToken?: string;
  chatId?: string;
  callbackSecret?: string;
  mobileBaseUrl?: string;
  ttlMs?: number;
  offlineMock?: boolean;
  fetchImpl?: typeof fetch;
}

const DEFAULT_CALLBACK_TTL_MS = 15 * 60_000;
const CALLBACK_VERSION = "bf-tg-cb-v1";
const COMPACT_PREFIX = "bf1";
const DESTRUCTIVE_OR_HIGH_RISK_DECISION_RE =
  /(merge|approve_merge|reject_merge|delete|destroy|drop|wipe|rm|force|allow_project)/i;

function buildCanonicalCallbackString(payload: TelegramCallbackPayload): string {
  return JSON.stringify([
    CALLBACK_VERSION,
    payload.escalationId,
    payload.decision,
    payload.nonce,
    payload.expiresAt,
  ]);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Compute HMAC-SHA256 hex signature for a Telegram callback payload.
 */
export function signCallbackNonce(payload: TelegramCallbackPayload, secret: string): string {
  if (!secret) {
    throw new Error("telegram_callback_secret_required");
  }
  return createHmac("sha256", secret).update(buildCanonicalCallbackString(payload)).digest("hex");
}

/**
 * Timing-safe verification of an HMAC-SHA256 Telegram callback signature.
 */
export function verifyCallbackSignature(
  payload: TelegramCallbackPayload,
  signature: string,
  secret: string,
): boolean {
  if (!secret || !signature) return false;
  const expected = signCallbackNonce(payload, secret);
  return timingSafeHexEqual(signature.trim().toLowerCase(), expected.toLowerCase());
}

/**
 * Only low-risk, non-destructive, non-merge actions may use 1-tap Telegram callback buttons.
 * High-risk, critical, destructive, and merge_approval escalations must route to `/m`.
 */
export function isLowRiskTelegramAction(escalation: EscalationRecord, option?: DecisionOption): boolean {
  if (escalation.kind === "merge_approval") {
    return false;
  }
  if (escalation.riskTier === "high" || escalation.riskTier === "critical") {
    return false;
  }
  if (option) {
    if (option.riskTier !== "low") return false;
    if (option.reversibility === "irreversible") return false;
    if (DESTRUCTIVE_OR_HIGH_RISK_DECISION_RE.test(option.id)) return false;
    return true;
  }
  return escalation.riskTier === "low";
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function normalizeMobileBaseUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "http://127.0.0.1:4310";
  return trimmed.replace(/\/+$/, "");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export class TelegramNotifier {
  private readonly botToken: string;
  private readonly defaultChatId: string;
  private readonly callbackSecret: string;
  private readonly mobileBaseUrl: string;
  private readonly ttlMs: number;
  private readonly offlineMockOverride?: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly consumedNonces = new Map<string, number>();
  private readonly issuedCompactCallbacks = new Map<string, TelegramSignedCallback>();

  constructor(options: TelegramNotifierOptions = {}) {
    this.botToken = (options.botToken ?? process.env.BOT_FACTORY_TELEGRAM_BOT_TOKEN ?? "").trim();
    this.defaultChatId = (options.chatId ?? process.env.BOT_FACTORY_TELEGRAM_CHAT_ID ?? "").trim();
    this.callbackSecret =
      (options.callbackSecret ?? process.env.BOT_FACTORY_TELEGRAM_CALLBACK_SECRET ?? "").trim() ||
      randomBytes(32).toString("hex");
    this.mobileBaseUrl = normalizeMobileBaseUrl(
      options.mobileBaseUrl ?? process.env.BOT_FACTORY_MOBILE_URL ?? process.env.BOT_FACTORY_TAILSCALE_URL,
    );
    this.ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.trunc(options.ttlMs)
        : DEFAULT_CALLBACK_TTL_MS;
    this.offlineMockOverride = options.offlineMock;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public isEnabled(): boolean {
    if (!this.botToken) return false;
    if (this.offlineMockOverride === true) return false;
    if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") return false;
    return true;
  }

  public getMobileReviewUrl(escalationId?: string): string {
    if (!escalationId) return `${this.mobileBaseUrl}/m`;
    return `${this.mobileBaseUrl}/m?escalation=${encodeURIComponent(escalationId)}`;
  }

  public createSignedCallback(
    escalationId: string,
    decision: string,
    opts?: { nonce?: string; now?: number; ttlMs?: number },
  ): TelegramSignedCallback {
    const now = opts?.now ?? Date.now();
    const ttl = opts?.ttlMs ?? this.ttlMs;
    const payload: TelegramCallbackPayload = {
      escalationId,
      decision,
      nonce: opts?.nonce?.trim() || randomUUID().replace(/-/g, "").slice(0, 16),
      expiresAt: now + ttl,
    };
    const signature = signCallbackNonce(payload, this.callbackSecret);
    const signed: TelegramSignedCallback = { ...payload, signature };
    this.issuedCompactCallbacks.set(payload.nonce, signed);
    return signed;
  }

  public formatEscalationAlert(
    escalation: EscalationRecord,
    opts?: { chatId?: string; now?: number },
  ): TelegramAlertPayload {
    const now = opts?.now ?? Date.now();
    const chatId = (opts?.chatId ?? this.defaultChatId) || "operator";
    const mobileUrl = this.getMobileReviewUrl(escalation.id);
    const riskBadge = escalation.riskTier.toUpperCase();
    const kindLabel = escalation.kind.replaceAll("_", " ");

    const lines = [
      `NEEDS YOU [${riskBadge}] · ${kindLabel}`,
      truncateText(escalation.title, 120),
      truncateText(escalation.summary, 280),
    ];

    if (escalation.report.evidence.length > 0) {
      lines.push(`Evidence: ${truncateText(escalation.report.evidence.slice(0, 2).join(" | "), 160)}`);
    }

    const keyboardRows: TelegramInlineButton[][] = [];
    const lowRiskRow: TelegramInlineButton[] = [];

    if (escalation.report.options.length > 0) {
      for (const opt of escalation.report.options) {
        if (!isLowRiskTelegramAction(escalation, opt)) continue;
        const signed = this.createSignedCallback(escalation.id, opt.id, { now });
        const compactData = `${COMPACT_PREFIX}:${signed.nonce}:${signed.signature.slice(0, 16)}`;
        lowRiskRow.push({
          text: truncateText(opt.label, 32),
          callback_data: compactData,
        });
      }
    } else if (isLowRiskTelegramAction(escalation)) {
      for (const fallback of [
        { id: "allow_once", label: "Allow Once" },
        { id: "deny", label: "Deny" },
      ]) {
        const signed = this.createSignedCallback(escalation.id, fallback.id, { now });
        const compactData = `${COMPACT_PREFIX}:${signed.nonce}:${signed.signature.slice(0, 16)}`;
        lowRiskRow.push({
          text: fallback.label,
          callback_data: compactData,
        });
      }
    }

    if (lowRiskRow.length > 0) {
      keyboardRows.push(lowRiskRow.slice(0, 3));
    }

    const highRiskNote =
      escalation.kind === "merge_approval" ||
      escalation.riskTier === "high" ||
      escalation.riskTier === "critical" ||
      lowRiskRow.length === 0;

    if (highRiskNote) {
      lines.push(`Review & decide in Mobile PWA: ${mobileUrl}`);
    }

    keyboardRows.push([
      {
        text: "Review in Mobile PWA (/m)",
        url: mobileUrl,
      },
    ]);

    return {
      chat_id: chatId,
      text: lines.join("\n"),
      reply_markup: {
        inline_keyboard: keyboardRows,
      },
    };
  }

  public verifyAndConsumeCallback(
    input: TelegramVerifyCallbackInput,
    opts?: { now?: number },
  ): TelegramVerifyCallbackResult {
    const now = opts?.now ?? Date.now();
    this.pruneExpiredTracking(now);

    let payload: TelegramCallbackPayload;
    let signature: string;

    if ("callbackData" in input) {
      const parts = typeof input.callbackData === "string" ? input.callbackData.trim().split(":") : [];
      if (parts.length !== 3 || parts[0] !== COMPACT_PREFIX || !parts[1] || !parts[2]) {
        return { ok: false, reason: "missing_fields", detail: "Malformed compact callback data." };
      }
      const nonce = parts[1];
      const sigPrefix = parts[2];
      const issued = this.issuedCompactCallbacks.get(nonce);
      if (!issued) {
        if (this.consumedNonces.has(nonce)) {
          return { ok: false, reason: "replayed", detail: "Callback nonce has already been consumed." };
        }
        return { ok: false, reason: "unknown_callback", detail: "Unknown or unissued callback nonce." };
      }
      if (!timingSafeHexEqual(sigPrefix.toLowerCase(), issued.signature.slice(0, 16).toLowerCase())) {
        return { ok: false, reason: "invalid_signature", detail: "Compact callback signature mismatch." };
      }
      payload = {
        escalationId: issued.escalationId,
        decision: issued.decision,
        nonce: issued.nonce,
        expiresAt: issued.expiresAt,
      };
      signature = issued.signature;
    } else if ("payload" in input) {
      if (
        !input.payload ||
        !isNonEmptyString(input.payload.escalationId) ||
        !isNonEmptyString(input.payload.decision) ||
        !isNonEmptyString(input.payload.nonce) ||
        typeof input.payload.expiresAt !== "number" ||
        !Number.isFinite(input.payload.expiresAt) ||
        !isNonEmptyString(input.signature)
      ) {
        return { ok: false, reason: "missing_fields", detail: "Missing required callback payload fields." };
      }
      payload = {
        escalationId: input.payload.escalationId.trim(),
        decision: input.payload.decision.trim(),
        nonce: input.payload.nonce.trim(),
        expiresAt: input.payload.expiresAt,
      };
      signature = input.signature.trim();
    } else {
      if (
        !isNonEmptyString(input.escalationId) ||
        !isNonEmptyString(input.decision) ||
        !isNonEmptyString(input.nonce) ||
        typeof input.expiresAt !== "number" ||
        !Number.isFinite(input.expiresAt) ||
        !isNonEmptyString(input.signature)
      ) {
        return { ok: false, reason: "missing_fields", detail: "Missing required callback fields." };
      }
      payload = {
        escalationId: input.escalationId.trim(),
        decision: input.decision.trim(),
        nonce: input.nonce.trim(),
        expiresAt: input.expiresAt,
      };
      signature = input.signature.trim();
    }

    if (!verifyCallbackSignature(payload, signature, this.callbackSecret)) {
      return { ok: false, reason: "invalid_signature", detail: "Callback HMAC signature verification failed." };
    }

    if (this.consumedNonces.has(payload.nonce)) {
      return { ok: false, reason: "replayed", detail: "Callback nonce has already been consumed." };
    }

    if (now > payload.expiresAt) {
      return { ok: false, reason: "expired", detail: "Callback token has expired." };
    }

    this.consumedNonces.set(payload.nonce, payload.expiresAt);
    this.issuedCompactCallbacks.delete(payload.nonce);

    return {
      ok: true,
      escalationId: payload.escalationId,
      decision: payload.decision,
      nonce: payload.nonce,
      expiresAt: payload.expiresAt,
    };
  }

  public async notifyEscalation(
    escalation: EscalationRecord,
    opts?: { chatId?: string; now?: number },
  ): Promise<TelegramSendResult> {
    const payload = this.formatEscalationAlert(escalation, opts);
    if (!this.isEnabled()) {
      return {
        ok: false,
        skipped: true,
        reason: process.env.BOT_FACTORY_OFFLINE_MOCK === "1" || this.offlineMockOverride ? "offline_mock" : "token_unset",
        payload,
      };
    }
    const targetChatId = (opts?.chatId ?? this.defaultChatId).trim();
    if (!targetChatId) {
      return {
        ok: false,
        skipped: true,
        reason: "chat_id_unset",
        payload,
      };
    }

    const endpoint = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, chat_id: targetChatId }),
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        reason: `telegram_http_${res.status}${errText ? `:${errText.slice(0, 120)}` : ""}`,
        payload,
      };
    }

    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: { message_id?: number } };
    return {
      ok: Boolean(data.ok ?? true),
      payload,
      messageId: data.result?.message_id,
    };
  }

  public toChannelHandler(): EscalationChannelHandler {
    return {
      id: "telegram",
      notify: async (notification: EscalationNotificationPayload) => {
        if (!this.isEnabled() || !this.defaultChatId) return;
        const asRecord: EscalationRecord = {
          id: notification.id,
          kind: (notification.kind as EscalationRecord["kind"]) ?? "permission",
          projectId: notification.projectId ?? null,
          missionId: notification.missionId ?? null,
          taskId: notification.taskId ?? null,
          agentId: notification.agentId ?? null,
          sessionId: notification.sessionId ?? null,
          riskTier: (notification.riskTier as EscalationRecord["riskTier"]) ?? "medium",
          title: notification.title,
          summary: notification.summary,
          report: {
            evidence: [],
            options: [],
            steelman: {},
            assumptions: [],
          },
          state: "pending",
          resumePolicy: "checkpoint_park",
          createdAt: notification.createdAt ?? Date.now(),
          expiresAt: notification.expiresAt ?? null,
        };
        await this.notifyEscalation(asRecord);
      },
    };
  }

  private pruneExpiredTracking(now: number): void {
    for (const [nonce, expiresAt] of this.consumedNonces.entries()) {
      if (now > expiresAt + this.ttlMs) {
        this.consumedNonces.delete(nonce);
      }
    }
    for (const [nonce, issued] of this.issuedCompactCallbacks.entries()) {
      if (now > issued.expiresAt + this.ttlMs) {
        this.issuedCompactCallbacks.delete(nonce);
      }
    }
  }
}
