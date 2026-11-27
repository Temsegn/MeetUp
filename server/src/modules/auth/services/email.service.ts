import nodemailer, { Transporter } from 'nodemailer';
import { env } from '../../../config/env';
import { logger } from '../../../infrastructure/logging/logger';

/**
 * Email delivery.
 *
 *  - When SMTP_HOST is configured: real delivery via nodemailer.
 *  - Otherwise: a console transport that logs a short summary
 *    so every flow is exercisable in development without a mail server.
 *
 * Callers should await `send` and handle failures for invite-critical mail.
 */

export interface EmailAttachment {
  filename: string;
  content: string | Buffer;
  contentType?: string;
}

export interface EmailIcalEvent {
  method: 'REQUEST' | 'CANCEL' | 'PUBLISH' | 'REPLY';
  content: string;
  filename?: string;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
  /** Nodemailer calendar MIME part (text/calendar; method=…). */
  icalEvent?: EmailIcalEvent;
  /** Prefer no-reply so invitation replies do not bounce into a monitored inbox. */
  replyTo?: string;
}

export class EmailDeliveryError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'EmailDeliveryError';
  }
}

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (!env.SMTP_HOST) return null;
  if (!transporter) {
    const hasAuth = Boolean(env.SMTP_USER && env.SMTP_PASS);
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT ?? 587,
      secure: env.SMTP_SECURE ?? false,
      auth: hasAuth
        ? {
            user: env.SMTP_USER!,
            pass: env.SMTP_PASS!,
          }
        : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
  }
  return transporter;
}

export function isSmtpConfigured(): boolean {
  return Boolean(env.SMTP_HOST);
}

/** Human hint for the most common SMTP failures (shown in logs / diagnostics). */
export function smtpFailureHint(message: string): string {
  if (/535|Username and Password not accepted|Invalid login|BadCredentials/i.test(message)) {
    return env.SMTP_HOST?.includes('gmail')
      ? 'Gmail rejected SMTP_USER/SMTP_PASS. Create a NEW App Password (Google Account → Security → 2-Step Verification → App passwords) and put it in SMTP_PASS. Changing the Google password revokes all App Passwords.'
      : 'The SMTP server rejected SMTP_USER/SMTP_PASS. Check the credentials with your mail provider.';
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|Greeting never received/i.test(message)) {
    return 'Cannot reach the SMTP server. Check SMTP_HOST/SMTP_PORT and that the server allows outbound SMTP (many VPS providers block ports 25/465/587 by default).';
  }
  if (/self.signed|certificate|wrong version number|SSL/i.test(message)) {
    return 'TLS mismatch: use SMTP_PORT=465 with SMTP_SECURE=true, or 587 with SMTP_SECURE=false.';
  }
  return 'See the SMTP error above.';
}

/**
 * Log in to the SMTP server without sending anything. Called at startup so a
 * revoked password / blocked port is a loud log line, not silently failed
 * invitations discovered days later.
 */
export async function verifySmtp(): Promise<{ ok: boolean; error?: string; hint?: string }> {
  const t = getTransporter();
  if (!t) return { ok: false, error: 'SMTP_HOST is not set', hint: 'Emails are only logged to the console.' };
  try {
    await t.verify();
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? (err as { response?: string }).response || err.message : String(err);
    return { ok: false, error, hint: smtpFailureHint(error) };
  }
}

export const emailService = {
  async send(
    message: EmailMessage,
  ): Promise<{ delivered: boolean; mode: 'smtp' | 'console'; messageId?: string }> {
    const t = getTransporter();
    if (!t) {
      logger.info('📧 [dev email transport — set SMTP_HOST/SMTP_USER/SMTP_PASS for real mail]', {
        to: message.to,
        subject: message.subject,
        hasIcal: Boolean(message.icalEvent),
        attachmentCount: message.attachments?.length ?? 0,
        textPreview: message.text.slice(0, 240),
      });
      return { delivered: false, mode: 'console' };
    }
    try {
      const info = await t.sendMail({
        from: env.EMAIL_FROM,
        to: message.to,
        replyTo: message.replyTo ?? 'no-reply@samtal.cc',
        subject: message.subject,
        text: message.text,
        html: message.html,
        attachments: message.attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
        })),
        icalEvent: message.icalEvent
          ? {
              method: message.icalEvent.method,
              content: message.icalEvent.content,
              filename: message.icalEvent.filename ?? 'invite.ics',
            }
          : undefined,
      });
      logger.info('Email sent', {
        to: message.to,
        subject: message.subject,
        messageId: info.messageId,
        hasIcal: Boolean(message.icalEvent),
      });
      return { delivered: true, mode: 'smtp', messageId: info.messageId };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code;
      logger.error('Email send failed', {
        to: message.to,
        subject: message.subject,
        err: raw,
        code,
      });
      const hint =
        code === 'EAUTH' || /Username and Password not accepted|BadCredentials|Invalid login/i.test(raw)
          ? 'Gmail rejected SMTP login. Turn on 2-Step Verification, create a new App Password, and set SMTP_USER/SMTP_PASS in server/.env (no spaces in the password).'
          : 'Could not send email. Check SMTP settings (SMTP_HOST, SMTP_USER, SMTP_PASS, EMAIL_FROM).';
      throw new EmailDeliveryError(hint, err);
    }
  },
};
