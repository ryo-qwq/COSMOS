import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cable,
  Copy,
  Check,
  Download,
  HardDrive,
  Play,
  Radio,
  Square,
  Terminal,
  Usb,
} from 'lucide-react';
import type {
  DetectorMode,
  DetectorProtocol,
  ExperimentDataset,
  RawEventRecord,
} from '../../types/cosmicwatch';
import { parseCosmicWatchLine, recordsToCsv } from '../../lib/parser';

interface SerialPortLike {
  open: (options: { baudRate: number }) => Promise<void>;
  close: () => Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
}

interface NavigatorWithSerial extends Navigator {
  serial?: {
    requestPort: () => Promise<SerialPortLike>;
  };
}

interface RawLogEntry {
  text: string;
  status: 'data' | 'banner' | 'header' | 'malformed';
}

interface SerialLivePanelProps {
  onStartSession: (dataset: ExperimentDataset) => void;
  onAppendRecord: (
    datasetId: string,
    record: RawEventRecord,
    detectedMode?: DetectorMode,
    detectorName?: string,
    protocol?: DetectorProtocol,
  ) => void;
  onAppendMalformed: (datasetId: string, line: string) => void;
  onLiveStateChange: (isLive: boolean) => void;
  activeLiveDataset: ExperimentDataset | null;
}

export function SerialLivePanel({
  onStartSession,
  onAppendRecord,
  onAppendMalformed,
  onLiveStateChange,
  activeLiveDataset,
}: SerialLivePanelProps) {
  const [status, setStatus] = useState<'idle' | 'serial' | 'demo'>('idle');
  const [conditionLabel, setConditionLabel] = useState('実機ライブ測定（含水率 15%）');
  const [moistureInput, setMoistureInput] = useState('15');
  const [sandDepth, setSandDepth] = useState('45');
  const [sandMass, setSandMass] = useState('16.2');
  const [detectedMode, setDetectedMode] = useState<DetectorMode>('UNKNOWN');
  const [detectedProtocol, setDetectedProtocol] = useState<DetectorProtocol>('unknown');
  const [detectorName, setDetectorName] = useState<string>('未検出');
  const [lastRecord, setLastRecord] = useState<RawEventRecord | null>(null);
  const [bannerLog, setBannerLog] = useState<string[]>([]);
  const [rawLogs, setRawLogs] = useState<RawLogEntry[]>([]);
  const [showRawLog, setShowRawLog] = useState(false);
  const [copiedLog, setCopiedLog] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [railedWarning, setRailedWarning] = useState(false);

  const portRef = useRef<SerialPortLike | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<string> | null>(null);
  const stopFlagRef = useRef(false);
  const demoTimerRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  const webSerialSupported =
    typeof navigator !== 'undefined' && Boolean((navigator as NavigatorWithSerial).serial);

  const pushRawLog = (text: string, logStatus: RawLogEntry['status']) => {
    setRawLogs((prev) => [...prev.slice(-14), { text, status: logStatus }]);
  };

  const createNewSession = (
    sourceLabel: string,
    initialProtocol: DetectorProtocol = 'unknown',
  ): ExperimentDataset => {
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const moistureNum = moistureInput.trim() === '' ? null : Number(moistureInput);
    const prefix = initialProtocol === 'ohashi' ? 'ohashi' : 'cosmos';
    const ds: ExperimentDataset = {
      id: `serial-${now.getTime()}`,
      name: `${prefix}_${stamp}.csv`,
      conditionLabel: conditionLabel.trim() || sourceLabel,
      moisturePercent: Number.isFinite(moistureNum) ? moistureNum : null,
      sandDepthCm: Number(sandDepth) || 0,
      sandMassKg: Number(sandMass) || 0,
      detectorMode: 'UNKNOWN',
      protocol: initialProtocol,
      source: 'serial',
      createdAt: now.toISOString(),
      color: '#34d399',
      rawRecords: [],
      malformedLines: [],
    };
    sessionIdRef.current = ds.id;
    onStartSession(ds);
    return ds;
  };

  const stopCapture = async () => {
    stopFlagRef.current = true;
    if (demoTimerRef.current !== null) {
      window.clearInterval(demoTimerRef.current);
      demoTimerRef.current = null;
    }
    try {
      if (readerRef.current) {
        await readerRef.current.cancel();
        readerRef.current.releaseLock();
        readerRef.current = null;
      }
      if (portRef.current) {
        await portRef.current.close();
        portRef.current = null;
      }
    } catch {
      // ignore close errors
    }
    setStatus('idle');
    onLiveStateChange(false);
  };

  useEffect(() => {
    return () => {
      void stopCapture();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startWebSerial = async () => {
    setErrorMsg(null);
    setRailedWarning(false);
    const nav = navigator as NavigatorWithSerial;
    if (!nav.serial) {
      setErrorMsg('このブラウザは Web Serial API に対応していません。Chrome または Edge をご利用ください。');
      return;
    }

    try {
      const port = await nav.serial.requestPort();
      await port.open({ baudRate: 9600 });
      portRef.current = port;
      stopFlagRef.current = false;

      const ds = createNewSession('実機シリアル測定');
      setDetectedMode('UNKNOWN');
      setDetectedProtocol('unknown');
      setDetectorName('接続中...');
      setBannerLog([]);
      setRawLogs([]);
      setShowRawLog(true);
      setStatus('serial');
      onLiveStateChange(true);

      if (!port.readable) {
        setErrorMsg('シリアルポートから読み取りストリームを取得できませんでした。');
        await stopCapture();
        return;
      }

      const decoder = new TextDecoderStream();
      const pipePromise = port.readable.pipeTo(
        decoder.writable as unknown as WritableStream<Uint8Array>,
      );
      const reader = decoder.readable.getReader();
      readerRef.current = reader;

      let buffer = '';
      let railedStreak = 0;
      let latestMode: DetectorMode = 'UNKNOWN';
      let latestProtocol: DetectorProtocol = 'unknown';
      let latestName: string | undefined;

      while (!stopFlagRef.current) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;

        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;

          const parsed = parseCosmicWatchLine(trimmed, new Date().toISOString());
          if (parsed.type === 'data' && parsed.record) {
            pushRawLog(trimmed, 'data');
            setLastRecord(parsed.record);

            if (parsed.protocol && parsed.protocol !== 'unknown') {
              latestProtocol = parsed.protocol;
              setDetectedProtocol(parsed.protocol);
            }
            if (parsed.detectorName && (!latestName || latestName === '接続中...')) {
              latestName = parsed.detectorName;
              setDetectorName(parsed.detectorName);
            }

            const railedThreshold = parsed.record.protocol === 'ohashi' ? 4095 : 1023;
            if (parsed.record.adc >= railedThreshold) {
              railedStreak++;
              if (railedStreak >= 3) setRailedWarning(true);
            } else {
              railedStreak = 0;
            }
            onAppendRecord(ds.id, parsed.record, latestMode, latestName, latestProtocol);
          } else if (parsed.type === 'banner') {
            pushRawLog(trimmed, 'banner');
            if (parsed.bannerText) {
              setBannerLog((prev) => [...prev.slice(-4), parsed.bannerText!]);
            }
            if (parsed.detectedMode) {
              latestMode = parsed.detectedMode;
              setDetectedMode(parsed.detectedMode);
            }
            if (parsed.protocol && parsed.protocol !== 'unknown') {
              latestProtocol = parsed.protocol;
              setDetectedProtocol(parsed.protocol);
            }
            if (parsed.detectorName) {
              latestName = parsed.detectorName;
              setDetectorName(parsed.detectorName);
            }
          } else if (parsed.type === 'header') {
            pushRawLog(trimmed, 'header');
          } else if (parsed.type === 'malformed') {
            pushRawLog(trimmed, 'malformed');
            onAppendMalformed(ds.id, trimmed);
          }
        }
      }

      await pipePromise.catch(() => {});
    } catch (err) {
      if ((err as Error)?.name !== 'NotFoundError') {
        setErrorMsg(
          `接続エラー: ${(err as Error)?.message ?? 'ポートを開けませんでした（Arduino IDE シリアルモニタや CosmicRay Recorder が開いていないか確認してください）'}`,
        );
      }
      await stopCapture();
    }
  };

  /**
   * 実機が手元にない発表会場でもライブ計測〜ローカル自動保存を実演できるデモ計測モード（OHASHI v2 13列形式）
   */
  const startDemoCapture = () => {
    setErrorMsg(null);
    setRailedWarning(false);
    const ds = createNewSession('デモライブ計測 (OHASHI v2)', 'ohashi');
    setDetectedMode('MASTER');
    setDetectedProtocol('ohashi');
    setDetectorName('OHASHI v2 (Demo)');
    setBannerLog(['OHASHI v2 (Simulated 13-col Stream)']);
    setRawLogs([]);
    setStatus('demo');
    onLiveStateChange(true);

    let ev = 0;
    let timeUs = 1_500_000;
    let deadtimeUs = 12_000;
    const moisture = Number(moistureInput) || 0;
    const scale = Math.max(0.75, 1 - (moisture / 30) * 0.18);

    demoTimerRef.current = window.setInterval(() => {
      ev += 1;
      timeUs += Math.round(700_000 + Math.random() * 800_000);
      deadtimeUs += Math.random() < 0.25 ? 34_100 : 125;
      const isHigh = Math.random() < 0.28 * scale;
      const adc = isHigh
        ? Math.min(4090, Math.round(900 + Math.random() * 1400 * scale))
        : Math.round(110 + Math.random() * 260);
      const tempC = Number((24.4 + (Math.random() - 0.5) * 0.4).toFixed(1));
      const humPct = Number((47.6 + (Math.random() - 0.5) * 0.8).toFixed(1));
      const pressHpa = Number((1013.5 + (Math.random() - 0.5) * 0.2).toFixed(1));
      const hasCoinc = Math.random() < 0.08;
      const dig3 = hasCoinc ? 1 : 0;
      const ana3 = hasCoinc ? Math.round(400 + Math.random() * 900) : 0;

      const rawLine = `${ev} ${timeUs} ${adc} ${deadtimeUs} ${tempC} ${humPct} ${pressHpa} 0 0 ${dig3} 0 0 ${ana3}`;
      const parsed = parseCosmicWatchLine(rawLine, new Date().toISOString());
      if (parsed.type === 'data' && parsed.record) {
        pushRawLog(rawLine, 'data');
        setLastRecord(parsed.record);
        onAppendRecord(ds.id, parsed.record, 'MASTER', 'OHASHI v2 (Demo)', 'ohashi');
      }
    }, 650);
  };

  const handleDownloadLiveCsv = () => {
    if (!activeLiveDataset || activeLiveDataset.rawRecords.length === 0) return;
    const csv = recordsToCsv(activeLiveDataset.rawRecords);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeLiveDataset.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleCopyRawLogs = async () => {
    if (rawLogs.length === 0) return;
    try {
      await navigator.clipboard.writeText(rawLogs.map((l) => l.text).join('\n'));
      setCopiedLog(true);
      window.setTimeout(() => setCopiedLog(false), 1800);
    } catch {
      // ignore clipboard error
    }
  };

  const liveCount = activeLiveDataset?.rawRecords.length ?? 0;
  const isOhashi = detectedProtocol === 'ohashi' || lastRecord?.protocol === 'ohashi';
  const activeCoincChannels = lastRecord?.coincidenceDig
    ? lastRecord.coincidenceDig
        .map((v, idx) => (v === 1 ? `Ext${idx + 1}(${lastRecord.coincidenceAna?.[idx] ?? 0})` : null))
        .filter(Boolean)
    : [];

  return (
    <div className="rounded-2xl border border-slate-800 bg-gradient-to-br from-slate-900/90 via-slate-900/75 to-slate-950 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold text-white">
            <Usb className="h-4 w-4 text-emerald-400" />
            実機ライブ計測（OHASHI v2 / CosmicWatch 自動判別・Web Serial 9600 bps）
          </h3>
          <p className="text-xs text-slate-400">
            Arduino IDE や CosmicRay Recorder を閉じた状態で USB 接続すると、OHASHI（13列 / 12-bit ADC）および旧 CosmicWatch を自動判別して IndexedDB へ保存します。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {status === 'idle' ? (
            <>
              <button
                type="button"
                onClick={startWebSerial}
                disabled={!webSerialSupported}
                className="inline-flex items-center gap-2 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 shadow-md shadow-sky-500/20 hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Cable className="h-3.5 w-3.5" />
                実機 USB 接続して開始
              </button>
              <button
                type="button"
                onClick={startDemoCapture}
                className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25"
              >
                <Play className="h-3.5 w-3.5" />
                デモライブ計測（OHASHI）
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void stopCapture()}
              className="inline-flex items-center gap-2 rounded-xl bg-rose-500 px-4 py-2 text-xs font-semibold text-white shadow-md shadow-rose-500/25 hover:bg-rose-400"
            >
              <Square className="h-3.5 w-3.5" />
              計測停止（データは保持）
            </button>
          )}

          {rawLogs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowRawLog((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700"
            >
              <Terminal className="h-3.5 w-3.5" />
              {showRawLog ? '生ログを隠す' : '生シリアルログ'}
            </button>
          )}

          {activeLiveDataset && liveCount > 0 && (
            <button
              type="button"
              onClick={handleDownloadLiveCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-sky-300 hover:bg-slate-700"
            >
              <Download className="h-3.5 w-3.5" />
              生 CSV 保存 ({liveCount}件)
            </button>
          )}
        </div>
      </div>

      {/* セッション条件設定（アイドル時） */}
      {status === 'idle' && (
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="col-span-2">
            <label className="block text-[11px] text-slate-400">今回の測定条件ラベル</label>
            <input
              type="text"
              value={conditionLabel}
              onChange={(e) => setConditionLabel(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400">含水率 (%)</label>
            <input
              type="number"
              min={0}
              max={100}
              value={moistureInput}
              onChange={(e) => setMoistureInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400">砂厚(cm) / 質量(kg)</label>
            <div className="mt-1 flex gap-1">
              <input
                type="number"
                value={sandDepth}
                onChange={(e) => setSandDepth(e.target.value)}
                className="w-1/2 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
              />
              <input
                type="number"
                step="0.1"
                value={sandMass}
                onChange={(e) => setSandMass(e.target.value)}
                className="w-1/2 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
              />
            </div>
          </div>
        </div>
      )}

      {/* ライブ受信モニター */}
      {status !== 'idle' && (
        <div className="mt-4 grid grid-cols-2 gap-3 rounded-xl border border-emerald-500/30 bg-slate-950/80 p-3.5 sm:grid-cols-5">
          <div>
            <div className="flex items-center gap-1.5 text-[11px] text-emerald-400">
              <Radio className="h-3.5 w-3.5 animate-pulse" />
              受信ステータス
            </div>
            <div className="mt-1 text-sm font-bold text-white">
              {status === 'serial' ? 'USB 実機受信中' : 'デモ計測中'}
            </div>
            <div className="text-[10px] text-slate-400">
              {detectorName} / {isOhashi ? 'OHASHI 12-bit' : detectedMode}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-400">累計受信イベント</div>
            <div className="mt-1 font-mono text-lg font-bold text-white">
              {liveCount.toLocaleString()}
            </div>
            {isOhashi && (
              <div className="text-[10px] text-slate-400">
                外部同時: {activeCoincChannels.length > 0 ? activeCoincChannels.join(', ') : 'なし'}
              </div>
            )}
          </div>
          <div>
            <div className="text-[11px] text-slate-400">
              {isOhashi ? '最新 ADC / 換算 mV' : '最新 SiPM 出力'}
            </div>
            <div className="mt-1 font-mono text-lg font-bold text-sky-300">
              {lastRecord
                ? isOhashi
                  ? `${lastRecord.adc} (${lastRecord.sipm_mV.toFixed(0)} mV)`
                  : `${lastRecord.sipm_mV.toFixed(1)} mV`
                : '—'}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-400">
              {isOhashi ? '環境 (温度 / 湿度 / 気圧)' : '最新 基板温度'}
            </div>
            <div className="mt-1 font-mono text-lg font-bold text-emerald-300">
              {lastRecord ? `${lastRecord.temp_C.toFixed(1)} °C` : '—'}
            </div>
            {isOhashi && lastRecord?.humidity_pct !== undefined && lastRecord?.pressure_hPa !== undefined && (
              <div className="font-mono text-[10px] text-slate-400">
                {lastRecord.humidity_pct.toFixed(1)}% / {lastRecord.pressure_hPa.toFixed(1)} hPa
              </div>
            )}
          </div>
          <div>
            <div className="flex items-center gap-1 text-[11px] text-slate-400">
              <HardDrive className="h-3 w-3 text-emerald-400" />
              ローカル保存
            </div>
            <div className="mt-1 text-xs font-semibold text-emerald-300">IndexedDB 自動保存中</div>
            <div className="truncate text-[10px] text-slate-500">
              {bannerLog[bannerLog.length - 1] ?? (isOhashi ? 'OHASHI 13列検出済み' : '待機中...')}
            </div>
          </div>
        </div>
      )}

      {/* 生シリアル受信ログ（デバッグ・実機フォーマット確認用） */}
      {showRawLog && rawLogs.length > 0 && (
        <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/90 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
              <Terminal className="h-3.5 w-3.5 text-sky-400" />
              生シリアル受信ログ（直近 {rawLogs.length} 行）
            </span>
            <button
              type="button"
              onClick={() => void handleCopyRawLogs()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] text-slate-300 hover:bg-slate-800"
            >
              {copiedLog ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              {copiedLog ? 'コピー済み' : 'ログをコピー'}
            </button>
          </div>
          <div className="max-h-36 overflow-y-auto font-mono text-[11px] leading-relaxed">
            {rawLogs.map((entry, idx) => (
              <div
                key={`${idx}-${entry.text.slice(0, 12)}`}
                className={
                  entry.status === 'data'
                    ? 'text-emerald-300'
                    : entry.status === 'malformed'
                      ? 'text-amber-300'
                      : 'text-slate-400'
                }
              >
                <span className="mr-2 text-[10px] opacity-60">[{entry.status}]</span>
                {entry.text}
              </div>
            ))}
          </div>
        </div>
      )}

      {railedWarning && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            {isOhashi
              ? 'ADC=4095 の飽和（張り付き）を連続検知しました。遮光状態またはゲイン調整を確認してください。'
              : 'ADC=1023 の張り付き（railed-A0 症状）を連続検知しました。検出器アセンブリ（SiPM／遮光）または基板の診断（Diagnostic.ino）を推奨します。'}
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}
    </div>
  );
}
