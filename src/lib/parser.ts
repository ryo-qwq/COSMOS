import type { DetectorMode, DetectorProtocol, RawEventRecord } from '../types/cosmicwatch';

export interface ParsedLineResult {
  type: 'data' | 'banner' | 'header' | 'empty' | 'malformed';
  record?: RawEventRecord;
  protocol?: DetectorProtocol;
  bannerText?: string;
  detectedMode?: DetectorMode;
  detectorName?: string;
}

const ISO_LIKE_RE = /^\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}/;
const DATE_ONLY_RE = /^\d{4}[-/]\d{2}[-/]\d{2}$/;
const TIME_ONLY_RE = /^\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;

/** Arduino Nano ESP32 (OHASHI v2) の 12-bit ADC -> mV 換算定数 */
const OHASHI_ADC_MAX = 4095;
const OHASHI_VREF_MV = 3300;

function ohashiAdcToMv(adc: number): number {
  return Number(((adc / OHASHI_ADC_MAX) * OHASHI_VREF_MV).toFixed(2));
}

function tryBuildOhashiRecord(
  pcTime: string,
  event: number,
  timeUs: number,
  adc: number,
  deadtimeUs: number,
  tempC: number,
  humPct: number,
  pressHpa: number,
  dig1: number,
  dig2: number,
  dig3: number,
  ana1: number,
  ana2: number,
  ana3: number,
  rawLine: string,
  explicitSipmMv?: number,
): RawEventRecord | null {
  const isDig = (v: number) => v === 0 || v === 1;
  const isAna = (v: number) => Number.isFinite(v) && v >= 0 && v <= OHASHI_ADC_MAX;

  if (
    !Number.isInteger(event) ||
    event < 0 ||
    !Number.isFinite(timeUs) ||
    timeUs < 0 ||
    !Number.isFinite(adc) ||
    adc < 0 ||
    adc > OHASHI_ADC_MAX ||
    !Number.isFinite(deadtimeUs) ||
    deadtimeUs < 0 ||
    !Number.isFinite(tempC) ||
    tempC <= -50 ||
    tempC >= 120 ||
    !Number.isFinite(humPct) ||
    humPct < 0 ||
    humPct > 100 ||
    !Number.isFinite(pressHpa) ||
    pressHpa < 300 ||
    pressHpa > 1200 ||
    !isDig(dig1) ||
    !isDig(dig2) ||
    !isDig(dig3) ||
    !isAna(ana1) ||
    !isAna(ana2) ||
    !isAna(ana3)
  ) {
    return null;
  }

  return {
    pc_time: pcTime,
    event,
    ardn_time_ms: Number((timeUs / 1000).toFixed(3)),
    adc,
    sipm_mV:
      explicitSipmMv !== undefined && Number.isFinite(explicitSipmMv) && explicitSipmMv >= 0
        ? explicitSipmMv
        : ohashiAdcToMv(adc),
    deadtime_ms: Number((deadtimeUs / 1000).toFixed(3)),
    temp_C: tempC,
    protocol: 'ohashi',
    humidity_pct: humPct,
    pressure_hPa: pressHpa,
    coincidenceDig: [dig1, dig2, dig3],
    coincidenceAna: [ana1, ana2, ana3],
    rawLine,
  };
}

/**
 * CosmicWatch (v2) および 加速キッチン OHASHI (v2) の 1 行を自動判別してパースする。
 *
 * 対応フォーマット:
 * 1. OHASHI 13列 (USBシリアル / microSD):
 *    Event Time[us] ADC[0-4095] Deadtime[us] Temp[C] Hum[%] Press[hPa] Dig1 Dig2 Dig3 Ana1 Ana2 Ana3
 * 2. OHASHI 14列 (CosmicRay Recorder 保存ファイル):
 *    Event PC_Timestamp Time[us] ADC Deadtime[us] Temp Hum Press Dig1..3 Ana1..3
 *    (または先頭が PC_Timestamp の 14 列 / スペース分割された日付+時刻の 15 トークン)
 * 3. COSMOS エクスポート OHASHI CSV (15列):
 *    pc_time,event,time_us,adc,sipm_mV,deadtime_us,temp_C,humidity_pct,pressure_hPa,dig1,dig2,dig3,ana1,ana2,ana3
 * 4. CosmicWatch 7列 (cosmicwatch.py):
 *    pc_time,event,ardn_time_ms,adc,sipm_mV,deadtime_ms,temp_C
 * 5. CosmicWatch 6列 (OLED.ino / SDCard.ino 生出力):
 *    event ardn_time_ms adc sipm_mV deadtime_ms temp_C
 */
export function parseCosmicWatchLine(line: string, fallbackTimeIso?: string): ParsedLineResult {
  const trimmed = line.trim();
  if (!trimmed) {
    return { type: 'empty' };
  }

  // バナー行 (### ... / # ...)
  if (trimmed.startsWith('#')) {
    const upper = trimmed.toUpperCase();
    let detectedMode: DetectorMode | undefined;
    if (upper.includes('SLAVE')) {
      detectedMode = 'SLAVE';
    } else if (upper.includes('MASTER')) {
      detectedMode = 'MASTER';
    }
    const protocol: DetectorProtocol | undefined = upper.includes('OHASHI')
      ? 'ohashi'
      : undefined;
    return {
      type: 'banner',
      bannerText: trimmed.replace(/^#+\s*/, ''),
      detectedMode,
      protocol,
      detectorName: protocol === 'ohashi' ? 'OHASHI (v2)' : undefined,
    };
  }

  // ヘッダー行
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('pc_time') ||
    lower.startsWith('event,') ||
    lower.startsWith('event ') ||
    lower.startsWith('event\t') ||
    lower.includes('ardn_time_ms') ||
    lower.includes('sipm_mv') ||
    lower.includes('time[us]') ||
    lower.includes('deadtime[us]') ||
    lower.includes('press[hpa]') ||
    lower.includes('humidity_pct')
  ) {
    return { type: 'header' };
  }

  // SD初期化失敗などのシステムメッセージ
  if (lower.includes('sd initialization') || lower.includes('comp_time')) {
    return { type: 'banner', bannerText: trimmed };
  }

  // カンマ・タブ・空白で分割（日付と時刻がスペース区切りの場合は結合しておく）
  const rawParts = trimmed.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  const parts: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    if (
      i + 1 < rawParts.length &&
      DATE_ONLY_RE.test(rawParts[i]) &&
      TIME_ONLY_RE.test(rawParts[i + 1])
    ) {
      parts.push(`${rawParts[i]}T${rawParts[i + 1]}`);
      i++;
    } else {
      parts.push(rawParts[i]);
    }
  }

  const nowIso = fallbackTimeIso ?? new Date().toISOString();

  // --- 1. COSMOS エクスポート OHASHI CSV (15列) ---
  if (parts.length === 15 && ISO_LIKE_RE.test(parts[0])) {
    const rec = tryBuildOhashiRecord(
      parts[0],
      Number(parts[1]),
      Number(parts[2]),
      Number(parts[3]),
      Number(parts[5]),
      Number(parts[6]),
      Number(parts[7]),
      Number(parts[8]),
      Number(parts[9]),
      Number(parts[10]),
      Number(parts[11]),
      Number(parts[12]),
      Number(parts[13]),
      Number(parts[14]),
      trimmed,
      Number(parts[4]),
    );
    if (rec) {
      return { type: 'data', protocol: 'ohashi', record: rec, detectorName: 'OHASHI (v2)' };
    }
  }

  // --- 2. OHASHI 14列以上 (CosmicRay Recorder: 第2列または第1列にタイムスタンプ + 13列以上のOHASHIデータ) ---
  if (parts.length >= 14) {
    if (ISO_LIKE_RE.test(parts[1])) {
      const rec = tryBuildOhashiRecord(
        parts[1],
        Number(parts[0]),
        Number(parts[2]),
        Number(parts[3]),
        Number(parts[4]),
        Number(parts[5]),
        Number(parts[6]),
        Number(parts[7]),
        Number(parts[8]),
        Number(parts[9]),
        Number(parts[10]),
        Number(parts[11]),
        Number(parts[12]),
        Number(parts[13]),
        trimmed,
      );
      if (rec) {
        return { type: 'data', protocol: 'ohashi', record: rec, detectorName: 'OHASHI (v2)' };
      }
    } else if (ISO_LIKE_RE.test(parts[0])) {
      const rec = tryBuildOhashiRecord(
        parts[0],
        Number(parts[1]),
        Number(parts[2]),
        Number(parts[3]),
        Number(parts[4]),
        Number(parts[5]),
        Number(parts[6]),
        Number(parts[7]),
        Number(parts[8]),
        Number(parts[9]),
        Number(parts[10]),
        Number(parts[11]),
        Number(parts[12]),
        Number(parts[13]),
        trimmed,
      );
      if (rec) {
        return { type: 'data', protocol: 'ohashi', record: rec, detectorName: 'OHASHI (v2)' };
      }
    }
  }

  // --- 3. OHASHI 13列以上 (USBシリアル生出力 / microSDログ / 最新FWの18列出力にも対応) ---
  if (parts.length >= 13) {
    const rec = tryBuildOhashiRecord(
      nowIso,
      Number(parts[0]),
      Number(parts[1]),
      Number(parts[2]),
      Number(parts[3]),
      Number(parts[4]),
      Number(parts[5]),
      Number(parts[6]),
      Number(parts[7]),
      Number(parts[8]),
      Number(parts[9]),
      Number(parts[10]),
      Number(parts[11]),
      Number(parts[12]),
      trimmed,
    );
    if (rec) {
      return { type: 'data', protocol: 'ohashi', record: rec, detectorName: 'OHASHI (v2)' };
    }
  }

  // --- 4. CosmicWatch 7列形式（先頭がタイムスタンプ） ---
  if (parts.length >= 7 && ISO_LIKE_RE.test(parts[0])) {
    const pc_time = parts[0];
    const event = Number(parts[1]);
    const ardn_time_ms = Number(parts[2]);
    const adc = Number(parts[3]);
    const sipm_mV = Number(parts[4]);
    const deadtime_ms = Number(parts[5]);
    const temp_C = Number(parts[6]);

    if (
      Number.isInteger(event) &&
      event >= 0 &&
      Number.isFinite(ardn_time_ms) &&
      ardn_time_ms >= 0 &&
      Number.isFinite(adc) &&
      adc >= 0 &&
      adc <= 1024 &&
      Number.isFinite(sipm_mV) &&
      sipm_mV >= 0 &&
      Number.isFinite(deadtime_ms) &&
      deadtime_ms >= 0 &&
      Number.isFinite(temp_C) &&
      temp_C > -50 &&
      temp_C < 120
    ) {
      return {
        type: 'data',
        protocol: 'cosmicwatch',
        record: {
          pc_time,
          event,
          ardn_time_ms,
          adc,
          sipm_mV,
          deadtime_ms,
          temp_C,
          protocol: 'cosmicwatch',
          rawLine: trimmed,
        },
      };
    }
    return { type: 'malformed' };
  }

  // --- 5. CosmicWatch 6列形式（タイムスタンプなしのArduino生出力） ---
  if (parts.length >= 6) {
    const event = Number(parts[0]);
    const ardn_time_ms = Number(parts[1]);
    const adc = Number(parts[2]);
    const sipm_mV = Number(parts[3]);
    const deadtime_ms = Number(parts[4]);
    const temp_C = Number(parts[5]);

    if (
      Number.isInteger(event) &&
      event >= 0 &&
      Number.isFinite(ardn_time_ms) &&
      ardn_time_ms >= 0 &&
      Number.isFinite(adc) &&
      adc >= 0 &&
      adc <= 1024 &&
      Number.isFinite(sipm_mV) &&
      sipm_mV >= 0 &&
      Number.isFinite(deadtime_ms) &&
      deadtime_ms >= 0 &&
      Number.isFinite(temp_C) &&
      temp_C > -50 &&
      temp_C < 120
    ) {
      return {
        type: 'data',
        protocol: 'cosmicwatch',
        record: {
          pc_time: nowIso,
          event,
          ardn_time_ms,
          adc,
          sipm_mV,
          deadtime_ms,
          temp_C,
          protocol: 'cosmicwatch',
          rawLine: trimmed,
        },
      };
    }
  }

  // 単一トークンで英数字・ハイフンの場合は検出器名バナーの可能性
  if (parts.length === 1 && /^[A-Za-z0-9_-]{2,39}$/.test(parts[0])) {
    return {
      type: 'banner',
      bannerText: parts[0],
      detectorName: parts[0],
    };
  }

  return { type: 'malformed' };
}

export interface ParsedCsvResult {
  rawRecords: RawEventRecord[];
  malformedLines: string[];
  detectedMode: DetectorMode;
  detectorName?: string;
  protocol: DetectorProtocol;
}

export function parseCosmicWatchCsv(rawText: string): ParsedCsvResult {
  const lines = rawText.split(/\r?\n/);
  const rawRecords: RawEventRecord[] = [];
  const malformedLines: string[] = [];
  let detectedMode: DetectorMode = 'UNKNOWN';
  let detectorName: string | undefined;
  let protocol: DetectorProtocol = 'unknown';

  for (const line of lines) {
    const res = parseCosmicWatchLine(line);
    if (res.type === 'data' && res.record) {
      rawRecords.push(res.record);
      if (res.protocol && protocol === 'unknown') {
        protocol = res.protocol;
      }
      if (res.detectorName && !detectorName) {
        detectorName = res.detectorName;
      }
    } else if (res.type === 'malformed') {
      malformedLines.push(line);
    } else if (res.type === 'banner') {
      if (res.detectedMode) detectedMode = res.detectedMode;
      if (res.detectorName) detectorName = res.detectorName;
      if (res.protocol && protocol === 'unknown') protocol = res.protocol;
    }
  }

  return { rawRecords, malformedLines, detectedMode, detectorName, protocol };
}

/**
 * 生イベント配列を CSV テキストに変換する（非破壊エクスポート用）
 * OHASHI データが含まれる場合は 15 列拡張形式、CosmicWatch のみの場合は 7 列互換形式で出力する。
 */
export function recordsToCsv(records: RawEventRecord[]): string {
  const hasOhashi = records.some((r) => r.protocol === 'ohashi');
  if (hasOhashi) {
    const header =
      'pc_time,event,time_us,adc,sipm_mV,deadtime_us,temp_C,humidity_pct,pressure_hPa,dig1,dig2,dig3,ana1,ana2,ana3';
    const rows = records.map((r) => {
      const timeUs = Math.round(r.ardn_time_ms * 1000);
      const deadUs = Math.round(r.deadtime_ms * 1000);
      const [d1, d2, d3] = r.coincidenceDig ?? [0, 0, 0];
      const [a1, a2, a3] = r.coincidenceAna ?? [0, 0, 0];
      return `${r.pc_time},${r.event},${timeUs},${r.adc},${r.sipm_mV.toFixed(2)},${deadUs},${r.temp_C.toFixed(2)},${(r.humidity_pct ?? 0).toFixed(1)},${(r.pressure_hPa ?? 0).toFixed(1)},${d1},${d2},${d3},${a1},${a2},${a3}`;
    });
    return [header, ...rows].join('\n');
  }

  const header = 'pc_time,event,ardn_time_ms,adc,sipm_mV,deadtime_ms,temp_C';
  const rows = records.map(
    (r) =>
      `${r.pc_time},${r.event},${r.ardn_time_ms},${r.adc},${r.sipm_mV.toFixed(2)},${r.deadtime_ms.toFixed(1)},${r.temp_C.toFixed(2)}`,
  );
  return [header, ...rows].join('\n');
}
