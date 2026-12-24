import { env } from "../config/env.js";
import { logger } from "./logger.js";

export type MailAttachment = {
  filename: string;
  content: Buffer;
  contentType?: string;
  /** When set, the file is inlined and referenced from HTML as `cid:<contentId>`. */
  contentId?: string;
};

export type MailMessage = {
  to: string;
  cc?: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: MailAttachment[];
};

/** Result of a send attempt; `delivered` is false when no provider is configured. */
export type MailResult = { delivered: boolean };

/** True when a real email provider is configured. */
export function isMailConfigured(): boolean {
  return Boolean(env.RESEND_API_KEY);
}

/**
 * Send a transactional email through Resend's HTTP API (no SDK needed).
 *
 * Without `RESEND_API_KEY` nothing leaves the server. Outside production the
 * plain-text body (including the action link) is logged so the flow can be
 * tested locally; in production only the fact that it was skipped is logged.
 *
 * Throws when the provider rejects the request.
 */
export async function sendMail(message: MailMessage): Promise<MailResult> {
  if (!env.RESEND_API_KEY) {
    logger.warn(
      { to: message.to, cc: message.cc, subject: message.subject },
      "Email provider not configured; message not sent",
    );
    if (env.NODE_ENV !== "production") {
      logger.info(
        { to: message.to, cc: message.cc, text: message.text },
        "DEV email body",
      );
    }
    return { delivered: false };
  }

  const attachments =
    message.attachments && message.attachments.length > 0
      ? message.attachments.map((a) => ({
          filename: a.filename,
          content: a.content.toString("base64"),
          ...(a.contentType ? { content_type: a.contentType } : {}),
          ...(a.contentId ? { content_id: a.contentId } : {}),
        }))
      : undefined;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [message.to],
      ...(message.cc && message.cc.length > 0 ? { cc: message.cc } : {}),
      subject: message.subject,
      text: message.text,
      html: message.html,
      ...(attachments ? { attachments } : {}),
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Email provider error ${response.status}: ${detail}`);
  }

  return { delivered: true };
}
