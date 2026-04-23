export interface EmailMessage {
  from: string;
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}

export interface EmailProvider {
  readonly providerId: string;
  readonly displayName: string;
  isConfigured(): boolean;
  sendEmail(message: EmailMessage): Promise<void>;
}

export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');
