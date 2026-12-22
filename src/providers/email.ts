import nodemailer from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';

export type OutgoingEmail = { to: string; subject: string; text: string; html?: string | null };

export interface EmailSender {
  readonly name: string;
  send(email: OutgoingEmail): Promise<void>;
}

export class SmtpEmailSender implements EmailSender {
  readonly name = 'smtp';
  private readonly transport: ReturnType<typeof nodemailer.createTransport>;
  constructor(
    opts: { host: string; port: number; secure: boolean; user?: string; password?: string },
    private readonly from: string,
  ) {
    this.transport = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      auth: opts.user ? { user: opts.user, pass: opts.password } : undefined,
      connectionTimeout: 15_000,
    });
  }
  async send(email: OutgoingEmail): Promise<void> {
    await this.transport.sendMail({ from: this.from, to: email.to, subject: email.subject, text: email.text, html: email.html ?? undefined });
  }
}

/** Development fallback when SMTP is not configured: logs that an email would be sent (never its body). */
export class LogEmailSender implements EmailSender {
  readonly name = 'log';
  constructor(private readonly log: FastifyBaseLogger) {}
  async send(email: OutgoingEmail): Promise<void> {
    this.log.info({ to: maskEmail(email.to), subject: email.subject }, 'email (SMTP not configured, not sent)');
  }
}

/** Test double: keeps sent emails in memory. */
export class MemoryEmailSender implements EmailSender {
  readonly name = 'memory';
  readonly sent: OutgoingEmail[] = [];
  async send(email: OutgoingEmail): Promise<void> {
    this.sent.push(email);
  }
}

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}
