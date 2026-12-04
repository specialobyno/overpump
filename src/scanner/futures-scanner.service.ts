import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { resolve } from 'path';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { KlineCandle } from '../binance/binance-futures.client';
import {
  BinanceFuturesClient,
  suggestedDelayMsBetweenBatches,
} from '../binance/binance-futures.client';
import { BrevoEmailProvider } from '../email/brevo-email.provider';
import {
  defaultPumpFilePath,
  syncPumpStoreAndFilterNewAlerts,
} from './pump-store';

const TWENTY_FOUR_H_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Minimum ((high − low) / low) × 100 over the kline window to qualify. */
const MIN_RANGE_PERCENT = 10_000;

/** 1h × 1000 = 1000h ≈ 41.67 days — covers 24h for “peak in last 24h” while honoring 1000 candles. */
const KLINES_INTERVAL = '1h';
const KLINES_LIMIT = 1000;

/** Klines with limit 1000 → weight 5; keep concurrency at 1 unless you raise delay. */
const DEFAULT_BATCH_CONCURRENCY = 10;
const DEFAULT_BATCH_DELAY_MS = suggestedDelayMsBetweenBatches(
  DEFAULT_BATCH_CONCURRENCY,
);

function approxEqualPrice(a: number, b: number): boolean {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return Math.abs(a - b) <= scale * 1e-9;
}

export interface AlertHit {
  symbol: string;
  lowestLow: number;
  highestHigh: number;
  rangePercent: number;
  klinesInterval: string;
  klinesLimit: number;
  /** First candle in the series at the session low (open time, UTC). */
  minLowOpenTimeIso: string;
  /** First candle in the series at the session high (open time, UTC). */
  maxHighOpenTimeIso: string;
  /** Absolute span in days between those two candle open times. */
  daysBetweenLowAndHigh: number;
  scanTimeIso: string;
}

function analyzeSymbol(
  symbol: string,
  candles: KlineCandle[],
  now: number,
): AlertHit | null {
  if (candles.length === 0) {
    return null;
  }

  const lows = candles.map((c) => c.low);
  const highs = candles.map((c) => c.high);
  const lowestLow = Math.min(...lows);
  const highestHigh = Math.max(...highs);

  if (!Number.isFinite(lowestLow) || lowestLow <= 0) {
    return null;
  }

  const rangePercent = ((highestHigh - lowestLow) / lowestLow) * 100;
  if (!Number.isFinite(rangePercent) || rangePercent < MIN_RANGE_PERCENT) {
    return null;
  }

  const troughIndex = lows.findIndex((l) => approxEqualPrice(l, lowestLow));
  if (troughIndex === -1) {
    return null;
  }

  const peakIndex = highs.findIndex((h) => approxEqualPrice(h, highestHigh));
  if (peakIndex === -1) {
    return null;
  }

  const troughCandle = candles[troughIndex];
  const peakCandle = candles[peakIndex];
  const windowStart = now - TWENTY_FOUR_H_MS;
  if (peakCandle.openTime < windowStart) {
    return null;
  }

  const daysBetweenLowAndHigh =
    Math.abs(peakCandle.openTime - troughCandle.openTime) / MS_PER_DAY;

  return {
    symbol,
    lowestLow,
    highestHigh,
    rangePercent,
    klinesInterval: KLINES_INTERVAL,
    klinesLimit: KLINES_LIMIT,
    minLowOpenTimeIso: new Date(troughCandle.openTime).toISOString(),
    maxHighOpenTimeIso: new Date(peakCandle.openTime).toISOString(),
    daysBetweenLowAndHigh,
    scanTimeIso: new Date(now).toISOString(),
  };
}

function buildEmailBodies(hits: AlertHit[]): { text: string; html: string } {
  const title = `Binance USDT futures — ${hits.length} symbol(s) matched`;

  const rowsText = hits
    .map(
      (h) =>
        `${h.symbol}\n` +
        `  Lowest low: ${h.lowestLow}\n` +
        `  Highest high: ${h.highestHigh}\n` +
        `  Range: ${h.rangePercent.toFixed(4)}% (min ${MIN_RANGE_PERCENT}%)\n` +
        `  Session low candle open (UTC): ${h.minLowOpenTimeIso}\n` +
        `  Session high candle open (UTC): ${h.maxHighOpenTimeIso}\n` +
        `  |High − low| time span: ${h.daysBetweenLowAndHigh.toFixed(2)} days\n` +
        `  Klines: last ${h.klinesLimit} × ${h.klinesInterval}\n`,
    )
    .join('\n');

  const text = `${title}\n\nScan time (UTC): ${hits[0]?.scanTimeIso ?? ''}\n\n${rowsText}`;

  const tableRows = hits
    .map(
      (h) => `
      <tr>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;">${escapeHtml(h.symbol)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;text-align:right;">${formatNum(h.lowestLow)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;text-align:right;">${formatNum(h.highestHigh)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;text-align:right;">${h.rangePercent.toFixed(4)}%</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;">${escapeHtml(h.minLowOpenTimeIso)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;">${escapeHtml(h.maxHighOpenTimeIso)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #e8eaed;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;text-align:right;">${h.daysBetweenLowAndHigh.toFixed(2)}</td>
      </tr>`,
    )
    .join('');

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;background:#f0f2f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f0f2f5;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="920" cellspacing="0" cellpadding="0" style="max-width:920px;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(60,64,67,.15);">
          <tr>
            <td style="background:linear-gradient(135deg,#0f172a,#1e3a5f);padding:20px 24px;">
              <p style="margin:0;font-family:system-ui,Segoe UI,sans-serif;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#94a3b8;">Overpump scanner</p>
              <h1 style="margin:8px 0 0;font-family:system-ui,Segoe UI,sans-serif;font-size:20px;font-weight:600;color:#f8fafc;">High–low range alert</h1>
              <p style="margin:8px 0 0;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;color:#cbd5e1;line-height:1.5;">
                USDT perpetual futures · Last <strong>${KLINES_LIMIT}</strong> candles · <strong>${KLINES_INTERVAL}</strong> · Range ≥ <strong>${MIN_RANGE_PERCENT}%</strong> · Session high printed within the last <strong>24 hours</strong>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px 8px;font-family:system-ui,Segoe UI,sans-serif;font-size:13px;color:#5f6368;">
              Scan time (UTC): <strong style="color:#202124;">${escapeHtml(hits[0]?.scanTimeIso ?? '')}</strong> · Matches: <strong style="color:#202124;">${hits.length}</strong>
            </td>
          </tr>
          <tr>
            <td style="padding:0 16px 24px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8eaed;border-radius:8px;border-collapse:separate;">
                <thead>
                  <tr style="background:#f8f9fa;">
                    <th align="left" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">Symbol</th>
                    <th align="right" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">Lowest low</th>
                    <th align="right" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">Highest high</th>
                    <th align="right" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">Range</th>
                    <th align="left" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">Low @ (UTC)</th>
                    <th align="left" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">High @ (UTC)</th>
                    <th align="right" style="padding:10px 12px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#5f6368;font-weight:600;">|Δ| days</th>
                  </tr>
                </thead>
                <tbody>${tableRows}</tbody>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:0 24px 24px;font-family:system-ui,Segoe UI,sans-serif;font-size:12px;color:#80868b;line-height:1.5;">
              Alerts only when range % ≥ ${MIN_RANGE_PERCENT}. Range % = ((highest high − lowest low) / lowest low) × 100 over the loaded window. Session low/high times use the first candle at each extreme in series order; the session high open time must fall in the last 24 hours. |Δ| days is the absolute span between those two open times.
            </td>
          </tr>
        </table>
        <p style="margin:16px 8px 0;font-family:system-ui,Segoe UI,sans-serif;font-size:11px;color:#9aa0a6;">Automated message · Binance Futures public API</p>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { text, html };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNum(n: number): string {
  if (!Number.isFinite(n)) {
    return String(n);
  }
  const abs = Math.abs(n);
  const digits = abs >= 1 ? 6 : 8;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

@Injectable()
export class FuturesScannerService implements OnModuleInit {
  private readonly logger = new Logger(FuturesScannerService.name);

  constructor(
    private readonly binance: BinanceFuturesClient,
    private readonly brevo: BrevoEmailProvider,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('SCANNER_RUN_ON_START') === 'true') {
      setTimeout(() => {
        void this.runScanWithTime();
      }, 2000);
    }
  }

  /** Comma-separated ALERT_RECIPIENTS (SCANNER_ALERT_RECIPIENTS still read as a fallback). */
  private getRecipients(): string[] {
    const raw =
      this.config.get<string>('ALERT_RECIPIENTS') ??
      this.config.get<string>('SCANNER_ALERT_RECIPIENTS') ??
      '';
    return raw
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
  }

  private getEmailFrom(): string | undefined {
    return this.config.get<string>('EMAIL_FROM')?.trim() || undefined;
  }

  @Cron(CronExpression.EVERY_HOUR)
  async runHourlyScan(): Promise<void> {
    await this.runScanWithTime();
  }

  async runScanWithTime(): Promise<AlertHit[]> {
    const now = Date.now();
    const result = await this.runScan();
    const endTime = Date.now();
    const elapsedTime = endTime - now;
    const minutes = Math.floor(elapsedTime / 60000);
    const seconds = Math.floor((elapsedTime % 60000) / 1000);
    this.logger.verbose(`Scan completed in ${minutes}m ${seconds}s`);
    return result;
  }

  /** Useful for tests or manual invocation. */
  async runScan(): Promise<AlertHit[]> {
    const now = Date.now();
    this.logger.log('Starting Binance USDT perpetual futures scan…');

    const symbols = await this.binance.listUsdtPerpetualSymbols();
    this.logger.log(`Exchange info: ${symbols.length} USDT perpetual symbols`);

    const rawConc = this.config.get<string>('SCANNER_BATCH_CONCURRENCY');
    const concurrency = Number(
      rawConc !== undefined && rawConc !== ''
        ? rawConc
        : String(DEFAULT_BATCH_CONCURRENCY),
    );
    const rawDelay = this.config.get<string>('SCANNER_BATCH_DELAY_MS');
    const delayMs =
      rawDelay !== undefined && rawDelay !== ''
        ? Number(rawDelay)
        : suggestedDelayMsBetweenBatches(
            Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 1,
          );

    const conc =
      Number.isFinite(concurrency) && concurrency > 0
        ? concurrency
        : DEFAULT_BATCH_CONCURRENCY;
    const delay =
      Number.isFinite(delayMs) && delayMs >= 0
        ? delayMs
        : DEFAULT_BATCH_DELAY_MS;

    this.logger.log(
      `Klines throttle: concurrency=${conc}, delayBetweenBatches=${delay}ms (~${((conc * 5 * 60_000) / Math.max(delay, 1)).toFixed(0)} weight/min @ weight 5/req)`,
    );

    const klinesMap = await this.binance.fetchKlinesBatched(
      symbols,
      KLINES_INTERVAL,
      KLINES_LIMIT,
      {
        concurrency: conc,
        delayMsBetweenBatches: delay,
      },
    );
    const hits: AlertHit[] = [];
    for (const sym of symbols) {
      const v = klinesMap.get(sym);
      if (!v || v instanceof Error) {
        continue;
      }
      const hit = analyzeSymbol(sym, v, now);
      if (hit) {
        hits.push(hit);
      }
    }

    hits.sort((a, b) => b.rangePercent - a.rangePercent);

    const rawPumpPath = this.config.get<string>('PUMP_STORE_PATH')?.trim();
    const pumpPath = rawPumpPath
      ? resolve(process.cwd(), rawPumpPath)
      : defaultPumpFilePath();
    const { newAlerts, skippedSymbols } = await syncPumpStoreAndFilterNewAlerts(
      pumpPath,
      hits,
      now,
    );
    this.logger.log(`Pump store file: ${pumpPath}`);

    if (hits.length === 0) {
      this.logger.log('Scan complete — no symbols matched filters.');
      return [];
    }

    for (const h of hits) {
      this.logger.warn(
        `MATCH ${h.symbol} | range ${h.rangePercent.toFixed(4)}% | low ${h.lowestLow} high ${h.highestHigh} | low @ ${h.minLowOpenTimeIso} | high @ ${h.maxHighOpenTimeIso} | |Δ| ${h.daysBetweenLowAndHigh.toFixed(2)}d`,
      );
    }

    if (skippedSymbols.length > 0) {
      this.logger.log(
        `Pump store (${pumpPath}): ${skippedSymbols.length} symbol(s) already alerted in last 24h — not emailed again: ${skippedSymbols.join(', ')}`,
      );
    }

    if (newAlerts.length === 0) {
      this.logger.log(
        'Pump dedup: no new symbols for email (all matches were already in pump.json).',
      );
    }

    const from = this.getEmailFrom();
    if (!from) {
      this.logger.error(
        'EMAIL_FROM is not set — cannot send alert email. Set EMAIL_FROM in .env (verified Brevo sender).',
      );
      return hits;
    }

    if (!this.brevo.isConfigured()) {
      this.logger.error('BREVO_API_KEY missing — skipping email.');
      return hits;
    }

    if (newAlerts.length === 0) {
      return hits;
    }

    const recipients = this.getRecipients();
    if (recipients.length === 0) {
      this.logger.error('ALERT_RECIPIENTS missing — skipping email.');
      return hits;
    }

    const { text, html } = buildEmailBodies(newAlerts);
    const subject = `[Overpump] ${newAlerts.length} Binance futures symbol(s) — range ≥ ${MIN_RANGE_PERCENT}% & 24h high`;

    try {
      await this.brevo.sendEmail({
        from,
        to: recipients,
        subject,
        text,
        html,
      });
      this.logger.log(`Alert email sent to ${recipients.join(', ')}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.error(`Failed to send email: ${msg}`);
    }

    return hits;
  }
}
