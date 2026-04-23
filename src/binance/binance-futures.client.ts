import { Injectable, Logger } from '@nestjs/common';

const FAPI_BASE = 'https://fapi.binance.com';

/** Binance UM futures: klines with limit ∈ [500,1000] cost weight 5 per request (see API docs). */
const KLINES_WEIGHT = 5;
/** Stay under typical 2400 weight/min IP cap with headroom. */
const SAFE_WEIGHT_PER_MIN = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface KlineCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

interface ExchangeInfoResponse {
  symbols: {
    symbol: string;
    status: string;
    contractType: string;
    quoteAsset: string;
  }[];
}

@Injectable()
export class BinanceFuturesClient {
  private readonly logger = new Logger(BinanceFuturesClient.name);

  /** USDT perpetual futures that are actively trading. */
  async listUsdtPerpetualSymbols(): Promise<string[]> {
    const res = await fetch(`${FAPI_BASE}/fapi/v1/exchangeInfo`);
    if (!res.ok) {
      throw new Error(`exchangeInfo failed: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as ExchangeInfoResponse;
    return data.symbols
      .filter(
        (s) =>
          s.status === 'TRADING' &&
          s.contractType === 'PERPETUAL' &&
          s.quoteAsset === 'USDT',
      )
      .map((s) => s.symbol);
  }

  /**
   * Last `limit` klines. Interval must cover at least 24h when checking recent highs
   * (e.g. 1h × 1000 ≈ 41.67 days).
   * Retries on 429 / 418 using Retry-After or exponential backoff.
   */
  async fetchKlines(
    symbol: string,
    interval: string,
    limit: number,
  ): Promise<KlineCandle[]> {
    const url = new URL(`${FAPI_BASE}/fapi/v1/klines`);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('interval', interval);
    url.searchParams.set('limit', String(limit));

    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await fetch(url);

      if (res.status === 429 || res.status === 418) {
        const ra = res.headers.get('Retry-After');
        const retrySec = ra ? parseInt(ra, 10) : NaN;
        const backoffSec = Number.isFinite(retrySec)
          ? retrySec
          : Math.min(2 ** attempt, 120);
        await res.text().catch(() => undefined);
        this.logger.warn(
          `klines ${symbol}: ${res.status} — retry in ${backoffSec}s (attempt ${attempt}/${maxAttempts})`,
        );
        if (attempt === maxAttempts) {
          throw new Error(
            `klines ${symbol}: rate limited after ${maxAttempts} attempts`,
          );
        }
        await sleep(backoffSec * 1000);
        continue;
      }

      if (!res.ok) {
        const body = await res.text();
        if (res.status >= 500 && attempt < maxAttempts) {
          const backoffMs = Math.min(500 * 2 ** attempt, 30_000);
          this.logger.warn(
            `klines ${symbol}: HTTP ${res.status} — retry in ${backoffMs}ms`,
          );
          await sleep(backoffMs);
          continue;
        }
        throw new Error(`klines ${symbol} failed: ${res.status} ${body}`);
      }

      const raw = (await res.json()) as (string | number)[][];
      return raw.map((row) => ({
        openTime: Number(row[0]),
        open: parseFloat(String(row[1])),
        high: parseFloat(String(row[2])),
        low: parseFloat(String(row[3])),
        close: parseFloat(String(row[4])),
        volume: parseFloat(String(row[5])),
        closeTime: Number(row[6]),
      }));
    }

    throw new Error(`klines ${symbol}: exhausted retries`);
  }

  /**
   * Fetch klines for many symbols. Default tuning targets Binance UM futures IP weight
   * (~2400/min): each kline request with limit 500–1000 costs weight {@link KLINES_WEIGHT}.
   *
   * Use low `concurrency` (1–2) and `delayMsBetweenBatches` large enough that
   * `(concurrency * KLINES_WEIGHT * 60000) / batchPeriodMs <= SAFE_WEIGHT_PER_MIN`.
   */
  async fetchKlinesBatched(
    symbols: string[],
    interval: string,
    limit: number,
    options: { concurrency: number; delayMsBetweenBatches: number },
  ): Promise<Map<string, KlineCandle[] | Error>> {
    const out = new Map<string, KlineCandle[] | Error>();
    const { concurrency, delayMsBetweenBatches } = options;

    const weightPerRequest =
      limit > 1000 ? 10 : limit >= 500 ? 5 : limit >= 100 ? 2 : 1;
    this.logger.debug(
      `Klines batch: ${symbols.length} symbols, concurrency=${concurrency}, delayBetweenBatches=${delayMsBetweenBatches}ms, est. weight/request=${weightPerRequest}`,
    );

    for (let i = 0; i < symbols.length; i += concurrency) {
      const batch = symbols.slice(i, i + concurrency);

      this.logger.warn('Running batch ', i);
      await Promise.all(
        batch.map(async (sym) => {
          try {
            const k = await this.fetchKlines(sym, interval, limit);
            out.set(sym, k);
          } catch (e) {
            const err = e instanceof Error ? e : new Error(String(e));
            this.logger.warn(`Klines error for ${sym}: ${err.message}`);
            out.set(sym, err);
          }
        }),
      );
      if (i + concurrency < symbols.length && delayMsBetweenBatches > 0) {
        await sleep(delayMsBetweenBatches);
      }
    }

    return out;
  }
}

/** Minimum delay between kline batches (ms) for given concurrency to stay near SAFE_WEIGHT_PER_MIN. */
export function suggestedDelayMsBetweenBatches(
  concurrency: number,
  weightPerRequest: number = KLINES_WEIGHT,
): number {
  const c = Math.max(1, concurrency);
  const w = Math.max(1, weightPerRequest);
  return Math.ceil((c * w * 60_000) / SAFE_WEIGHT_PER_MIN);
}
