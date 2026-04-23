import { BrevoClient } from '@getbrevo/brevo';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EmailMessage, EmailProvider } from '../ports/email.port';

@Injectable()
export class BrevoEmailProvider implements EmailProvider {
  readonly providerId = 'brevo';
  readonly displayName = 'Brevo';

  private readonly logger = new Logger(BrevoEmailProvider.name);
  private readonly apiKey: string;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('BREVO_API_KEY') || '';
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  private parseFrom(from: string): { email: string; name: string } {
    const match = from.match(/^(.+?)\s*<([^>]+)>$/);
    if (match) {
      return { name: match[1].trim(), email: match[2].trim() };
    }
    return { email: from, name: from };
  }

  private normalizeRecipients(
    to: string | string[],
  ): { email: string; name?: string }[] {
    const list = Array.isArray(to) ? to : [to];
    return list.map((email) => ({ email: email.trim() }));
  }

  async sendEmail(message: EmailMessage): Promise<void> {
    if (!this.isConfigured()) {
      throw new Error('Brevo is not configured (BREVO_API_KEY)');
    }

    const client = new BrevoClient({ apiKey: this.apiKey });
    const sender = this.parseFrom(message.from);
    try {
      await client.transactionalEmails.sendTransacEmail({
        subject: message.subject,
        textContent: message.text,
        htmlContent: message.html,
        sender: { email: sender.email, name: sender.name },
        to: this.normalizeRecipients(message.to),
      });
    } catch (error) {
      const err = error as { message?: string; statusCode?: number };
      const msg = err.message || String(error);
      this.logger.error(`Brevo error (${err.statusCode ?? 'unknown'}): ${msg}`);
      throw new Error(`Brevo: ${msg}`);
    }
  }
}
