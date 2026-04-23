import { readFile, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import type { AlertHit } from './futures-scanner.service';

const TWENTY_FOUR_H_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FILENAME = 'pump.json';

export interface PumpAlertRecord {
  symbol: string;
  highestHigh: number;
  highestHighDate: string;
  lowestLow: number;
  lowestLowDate: string;
  alertTime: string;
}

/**
 * Repo-root `pump.json`, independent of `process.cwd()` (which follows where you launched the shell).
 * Compiled file lives at `dist/scanner/pump-store.js` → two levels up is project root.
 */
export function defaultPumpFilePath(): string {
  return resolve(join(__dirname, '..', '..'), DEFAULT_FILENAME);
}

function isPumpRecord(x: unknown): x is PumpAlertRecord {
  if (!x || typeof x !== 'object') {
    return false;
  }
  const o = x as Record<string, unknown>;
  return (
    typeof o.symbol === 'string' &&
    typeof o.highestHigh === 'number' &&
    typeof o.highestHighDate === 'string' &&
    typeof o.lowestLow === 'number' &&
    typeof o.lowestLowDate === 'string' &&
    typeof o.alertTime === 'string'
  );
}

function parsePumpFilePayload(raw: unknown): PumpAlertRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isPumpRecord);
}

export function prunePumpRecords(
  records: PumpAlertRecord[],
  nowMs: number,
): PumpAlertRecord[] {
  return records.filter((r) => {
    const t = new Date(r.alertTime).getTime();
    return Number.isFinite(t) && nowMs - t <= TWENTY_FOUR_H_MS;
  });
}

function hitToRecord(hit: AlertHit, alertTimeIso: string): PumpAlertRecord {
  return {
    symbol: hit.symbol,
    highestHigh: hit.highestHigh,
    highestHighDate: hit.maxHighOpenTimeIso,
    lowestLow: hit.lowestLow,
    lowestLowDate: hit.minLowOpenTimeIso,
    alertTime: alertTimeIso,
  };
}

export async function readPumpRecords(
  filePath: string,
): Promise<PumpAlertRecord[]> {
  try {
    const text = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(text) as unknown;
    return parsePumpFilePayload(parsed);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return [];
    }
    if (e instanceof SyntaxError) {
      return [];
    }
    throw e;
  }
}

export async function writePumpRecords(
  filePath: string,
  records: PumpAlertRecord[],
): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
}

/**
 * Drops entries with alertTime older than 24h, appends a row for each hit whose symbol
 * is not already in that windowed store, writes pump.json (creates file if missing),
 * and returns hits that qualify for a fresh email (not already stored).
 * When `hits` is empty, only prunes and rewrites the file.
 */
export async function syncPumpStoreAndFilterNewAlerts(
  filePath: string,
  hits: readonly AlertHit[],
  nowMs: number,
): Promise<{
  newAlerts: AlertHit[];
  records: PumpAlertRecord[];
  skippedSymbols: string[];
}> {
  const pruned = prunePumpRecords(await readPumpRecords(filePath), nowMs);

  if (hits.length === 0) {
    await writePumpRecords(filePath, pruned);
    return { newAlerts: [], records: pruned, skippedSymbols: [] };
  }

  const known = new Set(pruned.map((r) => r.symbol));
  const newAlerts: AlertHit[] = [];
  const skippedSymbols: string[] = [];
  const alertTimeIso = new Date(nowMs).toISOString();
  const records = [...pruned];

  for (const h of hits) {
    if (known.has(h.symbol)) {
      skippedSymbols.push(h.symbol);
      continue;
    }
    newAlerts.push(h);
    records.push(hitToRecord(h, alertTimeIso));
    known.add(h.symbol);
  }

  await writePumpRecords(filePath, records);

  return { newAlerts, records, skippedSymbols };
}
