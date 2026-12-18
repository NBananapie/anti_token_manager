import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpDown,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Compass,
  GitBranch,
  Layers,
  MessageSquare,
  Scissors,
  ShieldCheck,
  Terminal,
  Activity,
  TrendingUp,
  ExternalLink,
  Flame,
  Wrench,
  AlertTriangle
} from 'lucide-react';
import {
  ActiveSessionSnapshot,
  CheckpointEvent,
  ChildSessionSummary,
  GenerationTurn,
  HeavyStepSummary,
  CacheAnomaly,
  SessionDetail,
  SessionItem,
  SessionKind,
  formatCompactTokens,
  formatShortDateTime,
  formatTimeHms,
  formatUsd,
  getCacheAnomalyLabel,
  getContextHealthClass,
  maskSessionId,
  maskSessionTitle
} from '../types';
import ModelBadge from './ModelBadge';
import { canJumpHostConversation, jumpToHostConversation } from '../sidecarBridge';

interface Props {
  sessionId: string;
  detail: SessionDetail | null;
  preview?: SessionItem | ActiveSessionSnapshot | null;
  loading: boolean;
  privacyMode?: boolean;
  guardDrawer?: React.ReactNode;
  onBack: () => void;
  onOpenSession: (id: string) => void;
  onOpenLimitSettings?: () => void;
}

type ChartView = 'context' | 'latency';
type TurnFilter = 'all' | 'checkpoint' | 'anomaly' | 'bloat' | 'slow';
type TurnSortDir = 'desc' | 'asc';
type DerivedFilter = 'all' | 'subagent' | 'workflow' | 'side_query';

const INITIAL_TURN_BATCH = 60;
const TURN_BATCH_STEP = 60;

// Chart geometry constants
const W = 1120;
const H = 330;
const PAD_L = 56;
const PAD_R = 28;
const PAD_B = 42;

function formatBytesShort(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function pickReferenceLimit(detail: SessionDetail): { limit: number; label: string; isHistorical: boolean } {
  const cfgLimit = detail.contextConfig?.effectiveLimit || 256000;
  const cfgLabel = detail.contextConfig?.label || `${Math.round(cfgLimit / 1000)}K`;
  if (detail.checkpoints.length > 0) {
    const maxCpPeak = detail.checkpoints.reduce((m, c) => Math.max(m, c.peakContext || 0), 0);
    if (maxCpPeak > 0 && detail.peakContextTokens < cfgLimit * 0.68 && maxCpPeak < cfgLimit * 0.68) {
      const tiers = [128000, 256000, 320000, 384000, 448000, 512000, 768000, 840000];
      const closest = tiers.reduce(
        (best, t) => (Math.abs(t - maxCpPeak) < Math.abs(best - maxCpPeak) ? t : best),
        tiers[0]
      );
      const displayVal =
        Math.abs(closest - maxCpPeak) / maxCpPeak < 0.18
          ? closest
          : Math.ceil(maxCpPeak / 16000) * 16000;
      return {
        limit: displayVal,
        label: `历史压缩线 ~${Math.round(displayVal / 1000)}K`,
        isHistorical: true
      };
    }
  }
  return { limit: cfgLimit, label: `当前上限 ${cfgLabel}`, isHistorical: false };
}

function renderSessionKindTag(kind?: SessionKind, agentName?: string) {
  if (kind === 'workflow') {
    return (
      <span className="type-tag workflow">
        <GitBranch size={11} />
        {agentName ? `工作流 · ${agentName}` : '工作流'}
      </span>
    );
  }
  if (kind === 'subagent') {
    return (
      <span className="type-tag subagent">
        <Bot size={11} />
        {agentName ? `子代理 · ${agentName}` : '子代理'}
      </span>
    );
  }
  if (kind === 'side_query') {
    return (
      <span className="type-tag side_query">
        <Compass size={11} />
        侧边对话
      </span>
    );
  }
  return (
    <span className="type-tag main">
      <MessageSquare size={11} />
      主会话
    </span>
  );
}

function findNearestTurnIndex(turns: GenerationTurn[], ts: number): number {
  const n = turns.length;
  if (n <= 1) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((turns[mid].timestampMs || 0) < ts) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const prevDiff = Math.abs((turns[lo - 1].timestampMs || 0) - ts);
    const curDiff = Math.abs((turns[lo].timestampMs || 0) - ts);
    if (prevDiff <= curDiff) return lo - 1;
  }
  return lo;
}

interface ChildBand extends ChildSessionSummary {
  startI: number;
  endI: number;
}

interface StaticWaveProps {
  chartView: ChartView;
  orderedTurns: GenerationTurn[];
  checkpoints: CheckpointEvent[];
  childBands: ChildBand[];
  stepToPos: Map<number, number>;
  yMaxContext: number;
  yTicksContext: number[];
  maxTurnSec: number;
  refLimit: { limit: number; label: string; isHistorical: boolean };
  xTickIndices: number[];
  focusedCp: number | null;
  privacyMode: boolean;
  svgW: number;
  svgH: number;
  padL: number;
  padR: number;
  padT: number;
  plotW: number;
  plotH: number;
  onJumpToStep: (stepIndex: number | null, cpIndex?: number) => void;
}

const WaveformStaticLayer = React.memo(function WaveformStaticLayer({
  chartView,
  orderedTurns,
  checkpoints,
  childBands,
  stepToPos,
  yMaxContext,
  yTicksContext,
  maxTurnSec,
  refLimit,
  xTickIndices,
  focusedCp,
  privacyMode,
  svgW,
  svgH,
  padL,
  padR,
  padT,
  plotW,
  plotH,
  onJumpToStep
}: StaticWaveProps) {
  const n = orderedTurns.length;
  const yBase = padT + plotH;

  const xForIndex = useCallback(
    (i: number) => {
      if (n <= 1) return padL + plotW / 2;
      return padL + (i / (n - 1)) * plotW;
    },
    [n, padL, plotW]
  );

  const yForContext = useCallback(
    (val: number) => {
      const ratio = Math.min(1, Math.max(0, val / yMaxContext));
      return padT + plotH * (1 - ratio);
    },
    [yMaxContext, padT, plotH]
  );

  // Batch all static bars into crisp SVG <path> strings so 1,400+ turns take 3 DOM nodes instead of 2,800+
  const batchedPaths = useMemo(() => {
    if (n === 0) {
      return {
        cachePath: '',
        inputPath: '',
        anomalyInputPath: '',
        diamondPath: '',
        streamPath: '',
        ttftPath: ''
      };
    }
    const slotW = plotW / Math.max(n, 1);
    const barW = Math.max(1.1, Math.min(14, slotW * 0.84));
    const halfW = barW / 2;

    if (chartView === 'context') {
      const cacheSegs: string[] = [];
      const inputSegs: string[] = [];
      const anomalySegs: string[] = [];
      const diamondSegs: string[] = [];

      for (let i = 0; i < n; i++) {
        const t = orderedTurns[i];
        const cx = n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW;
        const x1 = (cx - halfW).toFixed(2);
        const x2 = (cx + halfW).toFixed(2);

        const totalH = Math.min(plotH, Math.max(0, (t.contextTokens / yMaxContext) * plotH));
        const cacheH = Math.min(totalH, Math.max(0, (t.cacheReadTokens / yMaxContext) * plotH));
        const inputH = Math.max(0.8, totalH - cacheH);
        const topY = yBase - totalH;

        if (cacheH > 0.2) {
          const yCacheTop = (yBase - cacheH).toFixed(2);
          cacheSegs.push(`M${x1} ${yBase}V${yCacheTop}H${x2}V${yBase}Z`);
        }

        const yInTop = topY.toFixed(2);
        const yInBot = Math.min(yBase, topY + inputH).toFixed(2);
        const rectCmd = `M${x1} ${yInBot}V${yInTop}H${x2}V${yInBot}Z`;

        if (t.cacheAnomaly) {
          anomalySegs.push(rectCmd);
          const dyTop = Math.max(padT, topY - 10).toFixed(2);
          const dyMid = Math.max(padT + 4, topY - 6).toFixed(2);
          const dyBot = Math.max(padT + 8, topY - 2).toFixed(2);
          const cxStr = cx.toFixed(2);
          diamondSegs.push(
            `M${cxStr} ${dyTop}L${(cx + 4).toFixed(2)} ${dyMid}L${cxStr} ${dyBot}L${(cx - 4).toFixed(2)} ${dyMid}Z`
          );
        } else {
          inputSegs.push(rectCmd);
        }
      }

      return {
        cachePath: cacheSegs.join(''),
        inputPath: inputSegs.join(''),
        anomalyInputPath: anomalySegs.join(''),
        diamondPath: diamondSegs.join(''),
        streamPath: '',
        ttftPath: ''
      };
    }

    const streamSegs: string[] = [];
    const ttftSegs: string[] = [];
    const secCeil = maxTurnSec * 1.12;

    for (let i = 0; i < n; i++) {
      const t = orderedTurns[i];
      const total = t.totalSec ?? 0;
      if (total <= 0) continue;
      const cx = n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW;
      const x1 = (cx - halfW).toFixed(2);
      const x2 = (cx + halfW).toFixed(2);

      const ttft = t.ttftSec ?? 0;
      const totalH = Math.min(plotH, (total / secCeil) * plotH);
      const ttftH = total > 0 ? (ttft / total) * totalH : 0;
      const streamH = Math.max(0, totalH - ttftH);

      if (streamH > 0.2) {
        const yTop = (yBase - totalH).toFixed(2);
        const yBot = (yBase - ttftH).toFixed(2);
        streamSegs.push(`M${x1} ${yBot}V${yTop}H${x2}V${yBot}Z`);
      }
      if (ttftH > 0.2) {
        const yTop = (yBase - ttftH).toFixed(2);
        ttftSegs.push(`M${x1} ${yBase}V${yTop}H${x2}V${yBase}Z`);
      }
    }

    return {
      cachePath: '',
      inputPath: '',
      anomalyInputPath: '',
      diamondPath: '',
      streamPath: streamSegs.join(''),
      ttftPath: ttftSegs.join('')
    };
  }, [chartView, n, orderedTurns, padL, plotW, plotH, yBase, yMaxContext, padT, maxTurnSec]);

  return (
    <>
      {/* Horizontal Y-Axis Gridlines */}
      {chartView === 'context'
        ? yTicksContext.map((tick) => {
            const y = yForContext(tick);
            return (
              <g key={`yt-${tick}`}>
                <line x1={padL} y1={y} x2={svgW - padR} y2={y} className="chart-grid" />
                <text x={padL - 6} y={y + 4} textAnchor="end" className="chart-axis-text">
                  {tick === 0 ? '0' : `${Math.round(tick / 1000)}K`}
                </text>
              </g>
            );
          })
        : [0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const val = maxTurnSec * 1.12 * frac;
            const y = padT + plotH * (1 - frac);
            return (
              <g key={`yl-${frac}`}>
                <line x1={padL} y1={y} x2={svgW - padR} y2={y} className="chart-grid" />
                <text x={padL - 6} y={y + 4} textAnchor="end" className="chart-axis-text">
                  {val.toFixed(0)}s
                </text>
              </g>
            );
          })}

      {/* Parallel Derived Sessions Swimlane (Subagent / Workflow / Side Conversation) */}
      {chartView === 'context' &&
        (() => {
          let lane0End = -Infinity;
          return childBands.map((cb) => {
            const x1 = xForIndex(cb.startI);
            const minW = svgW < 520 ? 8 : 10;
            const x2 = Math.max(x1 + minW, xForIndex(cb.endI));
            const useLane1 = x1 < lane0End + 3;
            if (!useLane1) {
              lane0End = x2;
            }
            const kind = cb.sessionType || 'subagent';
            const kindLabel =
              kind === 'workflow' ? '工作流' : kind === 'side_query' ? '侧边对话' : '子代理';
            return (
              <g key={`cb-${cb.conversation_id}`}>
                <rect
                  x={x1}
                  y={useLane1 ? 19 : 7}
                  width={Math.max(6, Math.min(x2 - x1, svgW - padR - x1))}
                  height={9}
                  rx={4.5}
                  className={`subagent-ribbon ${kind}`}
                >
                  <title>
                    {`${kindLabel} · ${cb.agentName}: ${privacyMode ? maskSessionTitle(cb.conversation_id, kind, cb.agentName) : cb.title} (${formatCompactTokens(cb.totalTokens)} tokens · ${formatUsd(cb.estimatedCostUsd)})`}
                  </title>
                </rect>
              </g>
            );
          });
        })()}

      {/* Batched Static Bars */}
      {chartView === 'context' ? (
        <g>
          {batchedPaths.cachePath && (
            <path d={batchedPaths.cachePath} fill="#60a5fa" opacity={0.72} />
          )}
          {batchedPaths.inputPath && (
            <path d={batchedPaths.inputPath} fill="#f59e0b" opacity={0.95} />
          )}
          {batchedPaths.anomalyInputPath && (
            <path d={batchedPaths.anomalyInputPath} fill="#dc2626" opacity={0.94} />
          )}
          {batchedPaths.diamondPath && (
            <path
              d={batchedPaths.diamondPath}
              fill="#dc2626"
              stroke="#ffffff"
              strokeWidth={1.1}
            />
          )}
        </g>
      ) : (
        <g>
          {batchedPaths.streamPath && <path d={batchedPaths.streamPath} fill="#06b6d4" />}
          {batchedPaths.ttftPath && <path d={batchedPaths.ttftPath} fill="#f59e0b" />}
        </g>
      )}

      {/* Threshold Ceiling Dashed Line */}
      {chartView === 'context' && refLimit.limit <= yMaxContext && (
        <g>
          <line
            x1={padL}
            y1={yForContext(refLimit.limit)}
            x2={svgW - padR}
            y2={yForContext(refLimit.limit)}
            className="chart-threshold-line"
          />
          <rect
            x={svgW - padR - 118}
            y={yForContext(refLimit.limit) - 18}
            width={118}
            height={16}
            rx={4}
            className="chart-threshold-pill"
          />
          <text
            x={svgW - padR - 59}
            y={yForContext(refLimit.limit) - 7}
            textAnchor="middle"
            className="chart-threshold-text"
          >
            {refLimit.label}
          </text>
        </g>
      )}

      {/* Checkpoint Anchors */}
      {chartView === 'context' &&
        checkpoints.map((cp) => {
          const beforePos = cp.beforeStepIndex != null ? stepToPos.get(cp.beforeStepIndex) : undefined;
          const afterPos = cp.afterStepIndex != null ? stepToPos.get(cp.afterStepIndex) : undefined;
          if (beforePos === undefined) return null;

          const bx = xForIndex(beforePos);
          const by = yForContext(cp.peakContext);
          const isFocused = focusedCp === cp.index;

          return (
            <g
              key={`cp-${cp.index}`}
              style={{ cursor: 'pointer' }}
              onClick={(e) => {
                e.stopPropagation();
                onJumpToStep(cp.beforeStepIndex, cp.index);
              }}
            >
              <line
                x1={bx}
                y1={padT}
                x2={bx}
                y2={padT + plotH}
                className={`cp-vline ${isFocused ? 'focused' : ''}`}
              />
              <circle
                cx={bx}
                cy={by}
                r={isFocused ? 5.5 : 4}
                fill="#ef4444"
                stroke="#ffffff"
                strokeWidth={1.5}
              />
              <rect
                x={bx - 12}
                y={Math.max(padT - 2, by - 22)}
                width={24}
                height={15}
                rx={4}
                fill={isFocused ? '#dc2626' : '#ef4444'}
              />
              <text
                x={bx}
                y={Math.max(padT - 2, by - 22) + 11}
                textAnchor="middle"
                fill="#ffffff"
                fontSize={10}
                fontWeight={700}
                fontFamily="var(--font-mono)"
              >
                #{cp.index}
              </text>
              {afterPos !== undefined && cp.resetContext != null && (
                <circle
                  cx={xForIndex(afterPos)}
                  cy={yForContext(cp.resetContext)}
                  r={3.5}
                  fill="#10b981"
                  stroke="#ffffff"
                  strokeWidth={1.2}
                />
              )}
            </g>
          );
        })}

      {/* Sparse X-Axis Ticks */}
      {xTickIndices.map((idx, pos) => {
        const t = orderedTurns[idx];
        const x = xForIndex(idx);
        const anchor = pos === 0 ? 'start' : pos === xTickIndices.length - 1 ? 'end' : 'middle';
        return (
          <g key={`xt-${idx}`}>
            <text x={x} y={svgH - 20} textAnchor={anchor} className="chart-axis-text strong">
              Step {t.stepIndex}
            </text>
            <text x={x} y={svgH - 6} textAnchor={anchor} className="chart-axis-sub">
              {formatShortDateTime(t.timestampMs)}
            </text>
          </g>
        );
      })}
    </>
  );
});

interface WaveformPanelProps {
  sessionId: string;
  orderedTurns: GenerationTurn[];
  checkpoints: CheckpointEvent[];
  compactionCount: number;
  cacheAnomalyCount: number;
  cacheAnomalyWastedUsd: number;
  cacheAnomalies: CacheAnomaly[];
  heavySteps: HeavyStepSummary[];
  childBands: ChildBand[];
  stepToPos: Map<number, number>;
  cpByBeforeStep: Map<number, CheckpointEvent>;
  yMaxContext: number;
  yTicksContext: number[];
  maxTurnSec: number;
  refLimit: { limit: number; label: string; isHistorical: boolean };
  xTickIndices: number[];
  focusedCp: number | null;
  privacyMode: boolean;
  onJumpToStep: (stepIndex: number | null, cpIndex?: number) => void;
}

const WaveformChartPanel = React.memo(function WaveformChartPanel({
  sessionId,
  orderedTurns,
  checkpoints,
  compactionCount,
  cacheAnomalyCount,
  cacheAnomalyWastedUsd,
  cacheAnomalies,
  heavySteps,
  childBands,
  stepToPos,
  cpByBeforeStep,
  yMaxContext,
  yTicksContext,
  maxTurnSec,
  refLimit,
  xTickIndices,
  focusedCp,
  privacyMode,
  onJumpToStep
}: WaveformPanelProps) {
  const [chartView, setChartView] = useState<ChartView>('context');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [showAllAnomalies, setShowAllAnomalies] = useState(false);
  const [showAllHeavy, setShowAllHeavy] = useState(false);
  const [wrapWidth, setWrapWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth < 680
      ? Math.max(300, window.innerWidth - 64)
      : W
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const svgBoxRef = useRef<{ left: number; width: number } | null>(null);

  useEffect(() => {
    setHoverIdx(null);
    setShowAllAnomalies(false);
    setShowAllHeavy(false);
  }, [sessionId]);

  // Measure container width so narrow Sidecar (<680px) renders full lifecycle waveform in 100% width without horizontal clipping
  useEffect(() => {
    const wrapEl = wrapRef.current;
    if (!wrapEl) return;
    const syncWidth = () => {
      svgBoxRef.current = null;
      const cw = Math.round(wrapEl.clientWidth);
      if (cw > 0) {
        setWrapWidth((prev) => (Math.abs(prev - cw) >= 2 ? cw : prev));
      }
    };
    syncWidth();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(wrapEl);
    return () => ro.disconnect();
  }, [orderedTurns.length]);

  const isCompactSvg = wrapWidth < 680;
  const svgW = isCompactSvg ? Math.max(300, wrapWidth) : W;
  const svgH = isCompactSvg ? 256 : H;
  const padL = isCompactSvg ? 40 : PAD_L;
  const padR = isCompactSvg ? 12 : PAD_R;
  const padT = childBands.length > 0 ? 36 : 24;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - PAD_B;
  const n = orderedTurns.length;

  const effectiveXTickIndices = useMemo(() => {
    if (!isCompactSvg || xTickIndices.length <= 3 || n <= 3) return xTickIndices;
    const midIdx = Math.round((n - 1) / 2);
    return [0, midIdx, n - 1];
  }, [isCompactSvg, xTickIndices, n]);

  const xForIndex = (i: number) => {
    if (n <= 1) return padL + plotW / 2;
    return padL + (i / (n - 1)) * plotW;
  };

  const yForContext = (val: number) => {
    const ratio = Math.min(1, Math.max(0, val / yMaxContext));
    return padT + plotH * (1 - ratio);
  };

  const yForSec = (val: number) => {
    const ratio = Math.min(1, Math.max(0, val / (maxTurnSec * 1.12)));
    return padT + plotH * (1 - ratio);
  };

  const handleSvgMouseEnter = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    svgBoxRef.current = { left: rect.left, width: rect.width };
  };

  const handleSvgMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (n === 0) return;
    let box = svgBoxRef.current;
    if (!box || box.width <= 0) {
      const rect = e.currentTarget.getBoundingClientRect();
      box = { left: rect.left, width: rect.width };
      svgBoxRef.current = box;
    }
    const relX = ((e.clientX - box.left) / box.width) * svgW;
    if (relX < padL - 8 || relX > svgW - padR + 8) {
      setHoverIdx((prev) => (prev === null ? prev : null));
      return;
    }
    const frac = Math.min(1, Math.max(0, (relX - padL) / plotW));
    const idx = n <= 1 ? 0 : Math.round(frac * (n - 1));
    setHoverIdx((prev) => (prev === idx ? prev : idx));
  };

  const hoveredTurn: GenerationTurn | null =
    hoverIdx !== null && orderedTurns[hoverIdx] ? orderedTurns[hoverIdx] : null;
  const hoveredCp = hoveredTurn ? cpByBeforeStep.get(hoveredTurn.stepIndex) || null : null;

  const slotW = plotW / Math.max(n, 1);
  const barW = Math.max(1.5, Math.min(14, slotW * 0.84));
  const yBase = padT + plotH;

  return (
    <section className="panel-card chart-panel" aria-label="上下文长度演变与性能波形">
      <div className="panel-header" style={{ marginBottom: 10 }}>
        <div className="panel-title-wrap">
          <h3 className="panel-title">
            {chartView === 'context'
              ? '上下文长度演变与压缩时机分析'
              : '逐轮首字等待 (TTFT) 与流式输出耗时'}
          </h3>
          <span className="panel-meta">
            {chartView === 'context'
              ? `共 ${n} 个推理步`
              : `峰值单步耗时 ${maxTurnSec.toFixed(1)}s`}
          </span>
        </div>

        <div className="segmented" role="group" aria-label="波形视图切换">
          <button
            type="button"
            className={`seg-btn ${chartView === 'context' ? 'active' : ''}`}
            onClick={() => setChartView('context')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <TrendingUp size={13} />
              上下文与压缩波形
            </span>
          </button>
          <button
            type="button"
            className={`seg-btn ${chartView === 'latency' ? 'active' : ''}`}
            onClick={() => setChartView('latency')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Activity size={13} />
              耗时与速率
            </span>
          </button>
        </div>
      </div>

      {/* Live Crosshair Readout Strip */}
      <div className="chart-readout-bar">
        {hoveredTurn ? (
          <>
            <strong className="mono">Step {hoveredTurn.stepIndex}</strong>
            <span className="mono">{formatShortDateTime(hoveredTurn.timestampMs)}</span>
            <ModelBadge model={hoveredTurn.model} />
            <span>
              上下文 <strong>{hoveredTurn.contextTokens.toLocaleString()}</strong>
              {' '}（输入 {hoveredTurn.inputTokens.toLocaleString()} + 缓存{' '}
              {hoveredTurn.cacheReadTokens.toLocaleString()}）
            </span>
            <span>
              输出 <strong>{hoveredTurn.outputTokens.toLocaleString()}</strong>
            </span>
            {hoveredTurn.streamTps != null && (
              <span style={{ color: 'var(--speed)', fontWeight: 600 }}>
                {hoveredTurn.streamTps} tok/s
              </span>
            )}
            {hoveredTurn.totalSec != null && (
              <span>
                TTFT {hoveredTurn.ttftSec?.toFixed(2)}s / 流式 {hoveredTurn.streamSec?.toFixed(2)}s
              </span>
            )}
            {hoveredCp && (
              <span className="cp-inline-tag">
                压缩 #{hoveredCp.index} ({hoveredCp.reductionPct ?? '-'}%)
              </span>
            )}
            {hoveredTurn.cacheAnomaly && (
              <span className="anomaly-inline-tag">
                {getCacheAnomalyLabel(hoveredTurn.cacheAnomaly.kind)} · 间隔 {hoveredTurn.cacheAnomaly.gapSec}s · 命中 {hoveredTurn.cacheAnomaly.prevHitPct}%→{hoveredTurn.cacheAnomaly.curHitPct}%
              </span>
            )}
          </>
        ) : (
          <div className="chart-legend-inline">
            {chartView === 'context' ? (
              <>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#f59e0b' }} />
                  新增输入
                </span>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#60a5fa' }} />
                  缓存命中
                </span>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#ef4444', borderRadius: '50%' }} />
                  触发压缩 ({compactionCount} 次)
                </span>
                {cacheAnomalyCount > 0 && (
                  <span className="legend-item">
                    <span className="legend-diamond" />
                    异常掉缓存 ({cacheAnomalyCount} 次)
                  </span>
                )}
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#10b981', borderRadius: '50%' }} />
                  压缩后重置基线
                </span>
                {childBands.length > 0 && (
                  <span className="legend-item">
                    <span className="legend-ribbon-pair">
                      <span className="legend-ribbon-swatch" />
                      {childBands.some((cb) => cb.sessionType === 'side_query') && (
                        <span className="legend-ribbon-swatch side" />
                      )}
                      {childBands.some((cb) => cb.sessionType === 'workflow') && (
                        <span className="legend-ribbon-swatch workflow" />
                      )}
                    </span>
                    派生会话时段
                  </span>
                )}
                <span className="legend-item">
                  <span className="legend-dash" />
                  {refLimit.label}
                </span>
              </>
            ) : (
              <>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#f59e0b' }} />
                  首字等待
                </span>
                <span className="legend-item">
                  <span className="legend-swatch" style={{ background: '#06b6d4' }} />
                  流式输出
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Interactive SVG Chart */}
      {n > 0 ? (
        <div
          ref={wrapRef}
          className="sawtooth-wrap"
          onScroll={() => {
            svgBoxRef.current = null;
          }}
        >
          <svg
            ref={svgRef}
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="sawtooth-svg"
            onMouseEnter={handleSvgMouseEnter}
            onMouseMove={handleSvgMouseMove}
            onMouseLeave={() => setHoverIdx(null)}
            onClick={() => {
              if (hoveredTurn) onJumpToStep(hoveredTurn.stepIndex);
            }}
            role="img"
            aria-label="会话上下文演变与压缩波形交互图"
          >
            <WaveformStaticLayer
              chartView={chartView}
              orderedTurns={orderedTurns}
              checkpoints={checkpoints}
              childBands={childBands}
              stepToPos={stepToPos}
              yMaxContext={yMaxContext}
              yTicksContext={yTicksContext}
              maxTurnSec={maxTurnSec}
              refLimit={refLimit}
              xTickIndices={effectiveXTickIndices}
              focusedCp={focusedCp}
              privacyMode={privacyMode}
              svgW={svgW}
              svgH={svgH}
              padL={padL}
              padR={padR}
              padT={padT}
              plotW={plotW}
              plotH={plotH}
              onJumpToStep={onJumpToStep}
            />

            {/* Single-bar Hover Highlight + Crosshair Overlay (zero mutation on static bars) */}
            {hoveredTurn && hoverIdx !== null && (
              <g pointerEvents="none">
                {(() => {
                  const hx = xForIndex(hoverIdx);
                  const hy =
                    chartView === 'context'
                      ? yForContext(hoveredTurn.contextTokens)
                      : yForSec(hoveredTurn.totalSec ?? 0);
                  const hHeight = Math.max(1, yBase - hy);
                  return (
                    <>
                      <rect
                        x={hx - barW / 2 - 0.8}
                        y={hy}
                        width={barW + 1.6}
                        height={hHeight}
                        fill="none"
                        stroke="var(--accent)"
                        strokeWidth={1.6}
                        rx={1}
                      />
                      <line
                        x1={hx}
                        y1={padT}
                        x2={hx}
                        y2={yBase}
                        className="chart-crosshair"
                      />
                      <circle
                        cx={hx}
                        cy={hy}
                        r={4.5}
                        fill="var(--accent)"
                        stroke="var(--bg-surface)"
                        strokeWidth={2}
                      />
                    </>
                  );
                })()}
              </g>
            )}
          </svg>
        </div>
      ) : (
        <div className="empty-cell">该会话暂无推理步数据</div>
      )}

      {/* Compact Checkpoint Snapshot Strip */}
      {checkpoints.length > 0 && (
        <div className="cp-strip" role="list" aria-label="上下文压缩事件清单">
          {checkpoints.map((cp) => (
            <button
              key={cp.index}
              type="button"
              role="listitem"
              className={`cp-chip ${focusedCp === cp.index ? 'active' : ''}`}
              onClick={() => onJumpToStep(cp.beforeStepIndex, cp.index)}
            >
              <div className="cp-chip-top">
                <span className="cp-chip-num">压缩 #{cp.index}</span>
                <span className="cp-chip-time">{formatTimeHms(cp.timestampMs)}</span>
                {cp.reductionPct !== null && (
                  <span className="cp-chip-pct">{cp.reductionPct.toFixed(1)}%</span>
                )}
              </div>
              <div className="cp-chip-vals">
                <span>峰值 {formatCompactTokens(cp.peakContext)}</span>
                <span>→</span>
                <span>
                  重置 {cp.resetContext != null ? formatCompactTokens(cp.resetContext) : '-'}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}

      {/* Short-Interval Cache Anomaly Quick Jump Strip */}
      {cacheAnomalies.length > 0 && (
        <div className="anomaly-strip">
          <span className="anomaly-strip-label">
            <AlertTriangle size={12} />
            异常掉缓存 ({cacheAnomalies.length} 次 · 多花 {formatUsd(cacheAnomalyWastedUsd)})
          </span>
          <div className="strip-chips" role="list" aria-label="短间隔异常掉缓存清单">
            {(showAllAnomalies ? cacheAnomalies.slice(0, 12) : cacheAnomalies.slice(0, 4)).map((an) => (
              <button
                key={`an-${an.stepIndex}`}
                type="button"
                role="listitem"
                className="anomaly-chip"
                onClick={() => onJumpToStep(an.stepIndex)}
                title={`Step ${an.stepIndex} ${getCacheAnomalyLabel(an.kind)}：距上轮仅 ${an.gapSec}s，命中率 ${an.prevHitPct}% → ${an.curHitPct}%，估算多花 ${formatUsd(an.wastedCostUsd)}`}
              >
                <span className="anomaly-kind">{getCacheAnomalyLabel(an.kind)}</span>
                <span className="mono">Step {an.stepIndex}</span>
                <span className="anomaly-meta">
                  {an.gapSec}s · {an.prevHitPct}%→{an.curHitPct}%
                </span>
                {an.wastedCostUsd > 0 && (
                  <span className="anomaly-cost">+{formatUsd(an.wastedCostUsd)}</span>
                )}
              </button>
            ))}
            {cacheAnomalies.length > 4 && (
              <button
                type="button"
                className="anomaly-chip"
                onClick={() => setShowAllAnomalies((v) => !v)}
              >
                <span>{showAllAnomalies ? '收起' : `+${Math.min(12, cacheAnomalies.length) - 4} 展开`}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Single-Step Token Bloat Attribution Strip */}
      {heavySteps.length > 0 && (
        <div className="bloat-strip">
          <span className="bloat-strip-label">
            <Flame size={12} />
            单步暴涨 Top
          </span>
          <div className="strip-chips" role="list" aria-label="单步上下文暴涨 Top 归因">
            {(showAllHeavy ? heavySteps : heavySteps.slice(0, 4)).map((hs) => {
              const topTool = hs.tools && hs.tools.length > 0 ? hs.tools[0] : null;
              const extraCount = Math.max(0, (hs.tools?.length || 0) - 1);
              const tooltipLines = (hs.tools || [])
                .slice(0, 5)
                .map((t) => {
                  const sz = formatBytesShort(t.bytes);
                  const tgt = !privacyMode && t.target ? ` (${t.target})` : '';
                  return `• ${t.toolName}${tgt}${sz ? ` · ${sz}` : ''}`;
                })
                .join('\n');
              return (
                <button
                  key={`hs-${hs.stepIndex}`}
                  type="button"
                  role="listitem"
                  className="bloat-chip"
                  onClick={() => onJumpToStep(hs.stepIndex)}
                  title={`Step ${hs.stepIndex} 单步增长 +${hs.deltaContextTokens.toLocaleString()} tokens${tooltipLines ? `\n主要输入来源：\n${tooltipLines}` : ''}`}
                >
                  <span className="bloat-delta">+{formatCompactTokens(hs.deltaContextTokens)}</span>
                  <span className="mono">Step {hs.stepIndex}</span>
                  {topTool && (
                    <span className="bloat-tool-tag">
                      {topTool.toolName}
                      {!privacyMode && topTool.target ? ` (${topTool.target.slice(0, 20)})` : ''}
                      {topTool.bytes ? ` · ${formatBytesShort(topTool.bytes)}` : ''}
                      {extraCount > 0 ? ` +${extraCount}` : ''}
                    </span>
                  )}
                </button>
              );
            })}
            {heavySteps.length > 4 && (
              <button
                type="button"
                className="bloat-chip"
                onClick={() => setShowAllHeavy((v) => !v)}
              >
                <span>{showAllHeavy ? '收起' : `+${heavySteps.length - 4} 展开`}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
});

interface TurnCardProps {
  turn: GenerationTurn;
  cpEvent: CheckpointEvent | null;
  cpPlacement: 'before' | 'after' | null;
  isCpHighlighted: boolean;
  showTechMeta: boolean;
  privacyMode: boolean;
  deferred: boolean;
  registerRef: (stepIndex: number, el: HTMLElement | null) => void;
}

const TurnCard = React.memo(function TurnCard({
  turn,
  cpEvent,
  cpPlacement,
  isCpHighlighted,
  showTechMeta,
  privacyMode,
  deferred,
  registerRef
}: TurnCardProps) {
  const totalSec = turn.totalSec ?? 0;
  const ttftPct =
    totalSec > 0 && turn.ttftSec != null ? Math.min(100, (turn.ttftSec / totalSec) * 100) : 0;
  const streamPct = Math.max(0, 100 - ttftPct);
  const meta = turn.metadata || {};

  const cpDividerNode = cpEvent ? (
    <div className="cp-divider">
      <Scissors size={13} />
      <span>
        触发上下文压缩 #{cpEvent.index}（Step {cpEvent.stepIndex} ·{' '}
        {formatTimeHms(cpEvent.timestampMs)}）
      </span>
      <span className="mono">
        峰值 {cpEvent.peakContext.toLocaleString()} → 重置{' '}
        {cpEvent.resetContext != null ? cpEvent.resetContext.toLocaleString() : '-'}
      </span>
      {cpEvent.reductionPct !== null && (
        <span className="cp-chip-pct">{cpEvent.reductionPct.toFixed(1)}%</span>
      )}
      {(cpEvent.costUsd ?? 0) > 0 && (
        <span className="mono" style={{ color: 'var(--cost)' }}>
          摘要消耗{' '}
          {formatCompactTokens(
            (cpEvent.inputTokens || 0) +
              (cpEvent.cacheReadTokens || 0) +
              (cpEvent.outputTokens || 0)
          )}{' '}
          · {formatUsd(cpEvent.costUsd)}
        </span>
      )}
    </div>
  ) : null;

  return (
    <>
      {cpPlacement === 'before' && cpDividerNode}
      <article
        ref={(el) => registerRef(turn.stepIndex, el)}
        className={`turn-card ${deferred ? 'deferred' : ''} ${isCpHighlighted ? 'highlighted' : ''} ${turn.cacheAnomaly ? 'cache-anomaly' : ''}`}
      >
        <div className="turn-head">
          <div className="turn-head-left">
            <span className="turn-idx">Step {turn.stepIndex}</span>
            <span className="cell-secondary" style={{ marginTop: 0 }}>
              {formatShortDateTime(turn.timestampMs)}
            </span>
            <ModelBadge model={turn.model} />
            <span className="turn-metric-pill">
              上下文 {formatCompactTokens(turn.contextTokens)}
            </span>
            {turn.cacheAnomaly && (
              <span
                className="turn-metric-pill anomaly"
                title={`短间隔（${turn.cacheAnomaly.gapSec}s）${getCacheAnomalyLabel(turn.cacheAnomaly.kind)}：命中率 ${turn.cacheAnomaly.prevHitPct}% → ${turn.cacheAnomaly.curHitPct}%，估算多花 ${formatUsd(turn.cacheAnomaly.wastedCostUsd)}`}
              >
                <AlertTriangle size={11} />
                {getCacheAnomalyLabel(turn.cacheAnomaly.kind)} · {turn.cacheAnomaly.gapSec}s · {turn.cacheAnomaly.prevHitPct}%→{turn.cacheAnomaly.curHitPct}%
              </span>
            )}
            {(turn.deltaContextTokens ?? 0) >= 12000 && (
              <span
                className="turn-metric-pill bloat"
                title={`较上一步新增上下文 +${(turn.deltaContextTokens ?? 0).toLocaleString()} tokens`}
              >
                +{formatCompactTokens(turn.deltaContextTokens ?? 0)}
              </span>
            )}
            {turn.streamTps != null ? (
              <span className="turn-metric-pill speed">流式 {turn.streamTps} tok/s</span>
            ) : turn.streamSec != null && turn.streamSec < 0.5 && turn.responseTokens > 0 ? (
              <span className="turn-metric-pill">单包输出 ({turn.responseTokens} tok)</span>
            ) : null}
            {turn.e2eTps != null && (
              <span className="turn-metric-pill">端到端 {turn.e2eTps} tok/s</span>
            )}
          </div>

          <div className="cell-secondary" style={{ marginTop: 0 }}>
            {turn.totalSec != null ? (
              <>
                TTFT <strong>{turn.ttftSec?.toFixed(2)}s</strong> · 流式{' '}
                <strong>{turn.streamSec?.toFixed(2)}s</strong> · 共{' '}
                <strong>{turn.totalSec.toFixed(2)}s</strong>
              </>
            ) : (
              '无耗时记录'
            )}
          </div>
        </div>

        {totalSec > 0 && (
          <div className="turn-timing-bar">
            <div className="timing-ttft" style={{ width: `${ttftPct}%` }} />
            <div className="timing-stream" style={{ width: `${streamPct}%` }} />
          </div>
        )}

        <div className="turn-tokens-row">
          <div className="turn-tokens-group">
            <span>
              输入 <strong>{turn.inputTokens.toLocaleString()}</strong>
            </span>
            <span>
              缓存 <strong>{(turn.cacheReadTokens || 0).toLocaleString()}</strong>
            </span>
            <span>
              输出 <strong>{turn.outputTokens.toLocaleString()}</strong>
              {' '}（思考 {(turn.thinkingTokens || 0).toLocaleString()} / 正文{' '}
              {(turn.responseTokens || 0).toLocaleString()}）
            </span>
          </div>
          <span className="mono" style={{ color: 'var(--cost)', fontWeight: 600 }}>
            {formatUsd(turn.costUsd)}
          </span>
        </div>

        {turn.bloatTools && turn.bloatTools.length > 0 && (
          <div className="turn-tools-row">
            <span className="turn-tools-label" title="导致本轮上下文增长的上一步工具返回与消息来源">
              <Flame size={11} />
              输入来源
            </span>
            {turn.bloatTools.slice(0, 5).map((tl, ti) => {
              const sz = formatBytesShort(tl.bytes);
              return (
                <span
                  key={`in-${tl.stepIndex}-${ti}`}
                  className={`tool-attr-pill ${tl.bytes && tl.bytes >= 12000 ? 'heavy' : ''}`}
                  title={`${tl.toolName}${!privacyMode && tl.target ? `: ${tl.target}` : ''}${sz ? ` (${sz})` : ''}`}
                >
                  {tl.toolName}
                  {!privacyMode && tl.target ? `: ${tl.target.slice(0, 26)}` : ''}
                  {sz ? ` · ${sz}` : ''}
                </span>
              );
            })}
          </div>
        )}

        {turn.calledTools && turn.calledTools.length > 0 && (
          <div className="turn-tools-row">
            <span className="turn-tools-label called" title="本轮模型决策并发起的工具调用">
              <Wrench size={11} />
              本轮调用
            </span>
            {turn.calledTools.slice(0, 6).map((tl, ti) => (
              <span
                key={`call-${tl.stepIndex}-${ti}`}
                className="tool-attr-pill called"
                title={`${tl.toolName}${!privacyMode && tl.target ? `: ${tl.target}` : ''}`}
              >
                {tl.toolName}
                {!privacyMode && tl.target ? `: ${tl.target.slice(0, 26)}` : ''}
              </span>
            ))}
          </div>
        )}

        {showTechMeta && (
          <div className="turn-tech-footer">
            <span>model_enum: {meta.model_enum || '-'}</span>
            <span>gen_idx: {turn.idx}</span>
            <span>claude: {meta.used_claude || 'false'}</span>
            <span>
              req:{' '}
              {privacyMode && meta.request_id
                ? `${meta.request_id.slice(0, 6)}••••`
                : meta.request_id || '-'}
            </span>
          </div>
        )}
      </article>
      {cpPlacement === 'after' && cpDividerNode}
    </>
  );
});

export default function SessionDetailPage({
  sessionId,
  detail,
  preview = null,
  loading,
  privacyMode = false,
  guardDrawer,
  onBack,
  onOpenSession,
  onOpenLimitSettings
}: Props) {
  const [turnFilter, setTurnFilter] = useState<TurnFilter>('all');
  const [turnSortDir, setTurnSortDir] = useState<TurnSortDir>('desc');
  const [sortAnnouncement, setSortAnnouncement] = useState<string>('');
  const [showTechMeta, setShowTechMeta] = useState(false);
  const [focusedCp, setFocusedCp] = useState<number | null>(null);
  const [derivedFilter, setDerivedFilter] = useState<DerivedFilter>('all');
  const [visibleTurnLimit, setVisibleTurnLimit] = useState<number>(INITIAL_TURN_BATCH);

  const turnRefs = useRef<Record<number, HTMLElement | null>>({});
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  const registerTurnRef = useCallback((stepIndex: number, el: HTMLElement | null) => {
    turnRefs.current[stepIndex] = el;
  }, []);

  // Support Escape key to step back cleanly when no drawer is open
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        document.activeElement?.tagName !== 'INPUT' &&
        !document.querySelector('.guard-drawer')
      ) {
        onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack]);

  // Reset filter & pagination when switching sessions
  useEffect(() => {
    setFocusedCp(null);
    setTurnFilter('all');
    setDerivedFilter('all');
    setVisibleTurnLimit(INITIAL_TURN_BATCH);
    setSortAnnouncement('');
    turnRefs.current = {};
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [sessionId]);

  const handleSelectTurnFilter = useCallback((nextFilter: TurnFilter) => {
    setTurnFilter(nextFilter);
    setVisibleTurnLimit(INITIAL_TURN_BATCH);
  }, []);

  // Turns sorted ascending by stepIndex for left-to-right sawtooth waveform progression
  const orderedTurns = useMemo(() => {
    if (!detail?.generations) return [];
    return [...detail.generations].sort((a, b) => a.stepIndex - b.stepIndex || a.idx - b.idx);
  }, [detail]);

  const stepToPos = useMemo(() => {
    const m = new Map<number, number>();
    orderedTurns.forEach((t, i) => m.set(t.stepIndex, i));
    return m;
  }, [orderedTurns]);

  const cpByBeforeStep = useMemo(() => {
    const m = new Map<number, CheckpointEvent>();
    for (const cp of detail?.checkpoints || []) {
      if (cp.beforeStepIndex != null) m.set(cp.beforeStepIndex, cp);
    }
    return m;
  }, [detail]);

  const cpStepSet = useMemo(() => {
    const s = new Set<number>();
    for (const cp of detail?.checkpoints || []) {
      if (cp.beforeStepIndex != null) s.add(cp.beforeStepIndex);
      if (cp.afterStepIndex != null) s.add(cp.afterStepIndex);
    }
    return s;
  }, [detail]);

  const filteredAscTurns = useMemo(() => {
    if (turnFilter === 'checkpoint') {
      return orderedTurns.filter((t) => cpStepSet.has(t.stepIndex));
    }
    if (turnFilter === 'anomaly') {
      return orderedTurns.filter((t) => Boolean(t.cacheAnomaly));
    }
    if (turnFilter === 'bloat') {
      return orderedTurns.filter((t) => (t.deltaContextTokens ?? 0) >= 12000);
    }
    if (turnFilter === 'slow') {
      return orderedTurns.filter((t) => (t.totalSec ?? 0) >= 15);
    }
    return orderedTurns;
  }, [orderedTurns, turnFilter, cpStepSet]);

  // Timeline turns ordered according to user preference (defaults to 'desc': newest Step N -> oldest Step 1)
  const sortedFilteredTurns = useMemo(() => {
    if (turnSortDir === 'asc') return filteredAscTurns;
    const rev = new Array<GenerationTurn>(filteredAscTurns.length);
    for (let i = 0; i < filteredAscTurns.length; i++) {
      rev[i] = filteredAscTurns[filteredAscTurns.length - 1 - i];
    }
    return rev;
  }, [filteredAscTurns, turnSortDir]);

  const visibleTurns = useMemo(() => {
    if (sortedFilteredTurns.length <= visibleTurnLimit) return sortedFilteredTurns;
    return sortedFilteredTurns.slice(0, visibleTurnLimit);
  }, [sortedFilteredTurns, visibleTurnLimit]);

  const hasMoreTurns = visibleTurns.length < sortedFilteredTurns.length;

  // Infinite scroll IntersectionObserver for smooth progressive loading
  useEffect(() => {
    if (!hasMoreTurns) return;
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver !== 'function') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleTurnLimit((prev) => prev + TURN_BATCH_STEP);
        }
      },
      { rootMargin: '360px 0px' }
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasMoreTurns, sortedFilteredTurns.length]);

  const canJump = canJumpHostConversation();

  const metrics = useMemo(() => {
    if (!detail) return null;
    const totalTokens = detail.totalInputTokens + detail.totalCacheReadTokens + detail.totalOutputTokens;
    const totalPrompt = detail.totalInputTokens + detail.totalCacheReadTokens;
    const cacheHitPct = totalPrompt > 0 ? (detail.totalCacheReadTokens / totalPrompt) * 100 : 0;
    const liveLimit = detail.contextConfig?.effectiveLimit || 256000;
    const used = detail.currentContextTokens || 0;
    const remaining = Math.max(0, liveLimit - used);
    const usedPct = liveLimit > 0 ? Math.min(100, (used / liveLimit) * 100) : 0;
    const refLimit = pickReferenceLimit(detail);

    const validReductions = detail.checkpoints
      .map((c) => c.reductionPct)
      .filter((v): v is number => v !== null);
    const avgReduction =
      validReductions.length > 0
        ? validReductions.reduce((a, b) => a + b, 0) / validReductions.length
        : null;

    const allChildren = detail.childSessions || [];
    const childTokens = allChildren.reduce((s, c) => s + c.totalTokens, 0);
    const childCost = allChildren.reduce((s, c) => s + c.estimatedCostUsd, 0);
    const childCalls = allChildren.reduce((s, c) => s + c.calls, 0);
    const childCompactions = allChildren.reduce((s, c) => s + (c.compactionCount || 0), 0);

    let subCnt = 0;
    let wfCnt = 0;
    let sideCnt = 0;
    for (const c of allChildren) {
      if (c.sessionType === 'workflow') wfCnt += 1;
      else if (c.sessionType === 'side_query') sideCnt += 1;
      else subCnt += 1;
    }

    return {
      totalTokens,
      cacheHitPct,
      liveLimit,
      used,
      remaining,
      usedPct,
      health: getContextHealthClass(usedPct),
      refLimit,
      avgReduction,
      hasDerived: allChildren.length > 0,
      derivedCounts: {
        subagent: subCnt,
        workflow: wfCnt,
        side_query: sideCnt,
        total: allChildren.length
      },
      childTokens,
      childCost,
      childCalls,
      combinedTokens: detail.combinedTotals?.totalTokens ?? totalTokens + childTokens,
      combinedCost: detail.combinedTotals?.estimatedCostUsd ?? detail.estimatedCostUsd + childCost,
      combinedCalls: detail.combinedTotals?.totalCalls ?? detail.totalCalls + childCalls,
      combinedCompactions: detail.combinedTotals?.compactionCount ?? detail.compactionCount + childCompactions
    };
  }, [detail]);

  const childBands = useMemo<ChildBand[]>(() => {
    if (!detail?.childSessions?.length || orderedTurns.length < 2) return [];
    return detail.childSessions.map((c) => {
      const startI = findNearestTurnIndex(orderedTurns, c.firstTimestampMs || 0);
      const endI = Math.max(
        startI,
        findNearestTurnIndex(orderedTurns, c.lastTimestampMs || c.firstTimestampMs || 0)
      );
      return { ...c, startI, endI };
    });
  }, [detail, orderedTurns]);

  const filteredDerivedSessions = useMemo(() => {
    const list = detail?.childSessions || [];
    if (derivedFilter === 'all') return list;
    return list.filter((c) => (c.sessionType || 'subagent') === derivedFilter);
  }, [detail, derivedFilter]);

  const jumpToStep = useCallback(
    (stepIndex: number | null, cpIndex?: number) => {
      if (cpIndex != null) setFocusedCp(cpIndex);
      if (stepIndex == null) return;
      setTurnFilter('all');
      const total = orderedTurns.length;
      const ascPos = stepToPos.get(stepIndex);
      if (ascPos !== undefined) {
        const targetDisplayIdx = turnSortDir === 'desc' ? total - 1 - ascPos : ascPos;
        setVisibleTurnLimit((prev) => Math.max(prev, targetDisplayIdx + 16));
      }
      setTimeout(() => {
        const el = turnRefs.current[stepIndex];
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 35);
    },
    [orderedTurns.length, stepToPos, turnSortDir]
  );

  const handleToggleSortDir = () => {
    const nextDir: TurnSortDir = turnSortDir === 'desc' ? 'asc' : 'desc';
    setTurnSortDir(nextDir);
    setVisibleTurnLimit(INITIAL_TURN_BATCH);
    setSortAnnouncement(
      nextDir === 'desc'
        ? `已按最新步优先排列，共 ${sortedFilteredTurns.length} 步`
        : `已按最早步优先排列，共 ${sortedFilteredTurns.length} 步`
    );
  };

  const yMaxContext = useMemo(() => {
    if (!detail || !metrics) return 260000;
    const rawMax = Math.max(detail.peakContextTokens || 0, metrics.refLimit.limit, 64000);
    const step = rawMax > 500000 ? 200000 : rawMax > 200000 ? 100000 : 50000;
    return Math.ceil((rawMax * 1.1) / step) * step;
  }, [detail, metrics]);

  const yTicksContext = useMemo(() => {
    const count = 4;
    const ticks: number[] = [];
    for (let i = 0; i <= count; i++) {
      ticks.push(Math.round((yMaxContext / count) * i));
    }
    return ticks;
  }, [yMaxContext]);

  const maxTurnSec = useMemo(() => {
    return orderedTurns.reduce((mx, t) => Math.max(mx, t.totalSec ?? 0), 5);
  }, [orderedTurns]);

  const xTickIndices = useMemo(() => {
    const n = orderedTurns.length;
    if (n === 0) return [];
    if (n <= 7) return orderedTurns.map((_, i) => i);
    const desired = 6;
    const res: number[] = [];
    for (let k = 0; k <= desired; k++) {
      const idx = Math.round((k / desired) * (n - 1));
      if (!res.includes(idx)) res.push(idx);
    }
    return res;
  }, [orderedTurns]);

  // Optimistic preview metrics while full detail JSON is in flight
  const previewTitle = detail?.title || preview?.title || '';
  const previewModel = detail?.latestModel || preview?.latestModel || '';
  const previewKind: SessionKind =
    detail?.sessionType ||
    (preview && 'sessionType' in preview ? preview.sessionType : 'main');
  const previewAgent =
    detail?.agentName ||
    (preview && 'agentName' in preview ? preview.agentName : '');

  return (
    <main className="app-main detail-page">
      {guardDrawer}

      {/* Top Breadcrumb & Title Header */}
      <div className="detail-top-bar">
        <div className="detail-nav-row">
          <button type="button" className="btn-ghost" onClick={onBack} title="返回上一级视图">
            <ArrowLeft size={14} />
            <span>返回</span>
          </button>

          {detail?.parentSession && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onOpenSession(detail.parentSession!.conversation_id)}
            >
              <Layers size={13} />
              <span>
                主会话:{' '}
                {privacyMode
                  ? maskSessionTitle(detail.parentSession.conversation_id, 'main')
                  : detail.parentSession.title.slice(0, 26)}
              </span>
            </button>
          )}

          {canJump && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => jumpToHostConversation(sessionId)}
              title="在 Antigravity 左侧主窗口直接打开此对话"
            >
              <ExternalLink size={13} />
              <span>主窗口打开对话</span>
            </button>
          )}
        </div>

        <div className="detail-title-block">
          <div className="detail-title-left">
            <h2 className="detail-page-title">
              {previewTitle
                ? privacyMode
                  ? maskSessionTitle(sessionId, previewKind, previewAgent)
                  : previewTitle
                : '正在加载会话详情...'}
            </h2>
            {(detail || preview) && (
              <div className="detail-meta-strip">
                {renderSessionKindTag(previewKind, previewAgent)}
                <span className="mono">
                  {privacyMode ? maskSessionId(sessionId) : sessionId}
                </span>
                {previewModel && <ModelBadge model={previewModel} />}
                {detail && (
                  <span>
                    {formatShortDateTime(detail.firstTimestampMs)} — {formatShortDateTime(detail.lastTimestampMs)}
                  </span>
                )}
              </div>
            )}
          </div>

          {detail && metrics && (
            <button
              type="button"
              className={`limit-pill clickable ${detail.contextConfig?.cloudOverrideBypassed ? 'bypassed' : ''}`}
              onClick={onOpenLimitSettings}
              title="点击修改或恢复本地客户端上下文上限"
            >
              <ShieldCheck size={13} />
              <span>当前阈值上限 {detail.contextConfig?.label || '256K'}</span>
            </button>
          )}
        </div>
      </div>

      {loading && !detail ? (
        <div className="panel-card empty-cell">正在解算会话上下文演变与逐轮时序数据...</div>
      ) : !detail || !metrics ? (
        <div className="panel-card empty-cell">未找到该会话的本地数据库记录</div>
      ) : (
        <>
          {/* 5-Card Session Summary Strip */}
          <section className="detail-kpi-grid" aria-label="会话核心指标">
            <article className="kpi-card detail-kpi">
              <div className="kpi-top">
                <span className="kpi-label" title="当前上下文 / 剩余空间">上下文 / 剩余</span>
                <span className={`ctx-pct-badge ${metrics.health}`}>
                  {metrics.usedPct.toFixed(1)}%
                </span>
              </div>
              <div className="kpi-value-row">
                <span className={`kpi-value ${metrics.health === 'ok' ? '' : metrics.health}`}>
                  {formatCompactTokens(metrics.used)}
                </span>
                <span className="kpi-unit">/ {formatCompactTokens(metrics.liveLimit)}</span>
              </div>
              <div className="kpi-sub">
                <span>剩余 {formatCompactTokens(metrics.remaining)}</span>
                <span>·</span>
                <span>峰值 {formatCompactTokens(detail.peakContextTokens)}</span>
              </div>
            </article>

            <article className="kpi-card detail-kpi">
              <div className="kpi-top">
                <span className="kpi-label">
                  {metrics.hasDerived ? '合并流转 Token' : '累计流转 Token'}
                </span>
              </div>
              <div className="kpi-value-row">
                <span className="kpi-value">
                  {formatCompactTokens(metrics.hasDerived ? metrics.combinedTokens : metrics.totalTokens)}
                </span>
                <span className="kpi-unit">tokens</span>
              </div>
              <div className="kpi-sub">
                {metrics.hasDerived ? (
                  <>
                    <span>主 {formatCompactTokens(metrics.totalTokens)}</span>
                    <span>·</span>
                    <span>派生 +{formatCompactTokens(metrics.childTokens)}</span>
                  </>
                ) : (
                  <>
                    <span>输出 {formatCompactTokens(detail.totalOutputTokens)}</span>
                    <span>·</span>
                    <span>思考 {detail.thinkingSharePct}%</span>
                  </>
                )}
              </div>
            </article>

            <article className="kpi-card detail-kpi">
              <div className="kpi-top">
                <span className="kpi-label">
                  {metrics.hasDerived ? '合并估算费用' : '估算费用'}
                </span>
                {detail.cacheSavingsPct > 0 && (
                  <span className="savings-pill">省 {detail.cacheSavingsPct}%</span>
                )}
              </div>
              <div className="kpi-value-row">
                <span className="kpi-value accent-cost">
                  {formatUsd(metrics.hasDerived ? metrics.combinedCost : detail.estimatedCostUsd)}
                </span>
                <span className="kpi-unit">USD</span>
              </div>
              <div className="kpi-sub">
                {metrics.hasDerived ? (
                  <>
                    <span>主 {formatUsd(detail.estimatedCostUsd)}</span>
                    <span>·</span>
                    <span>派生 +{formatUsd(metrics.childCost)}</span>
                  </>
                ) : (
                  <span>缓存已省 {formatUsd(detail.cacheSavingsUsd)}</span>
                )}
              </div>
            </article>

            <article className="kpi-card detail-kpi">
              <div className="kpi-top">
                <span className="kpi-label" title="缓存命中与输出速率">缓存与速率</span>
                {(detail.cacheAnomalyCount ?? 0) > 0 && (
                  <span
                    className="anomaly-pill"
                    title={`短间隔异常掉缓存 ${detail.cacheAnomalyCount} 次，估算多花 ${formatUsd(detail.cacheAnomalyWastedUsd)}`}
                  >
                    {detail.cacheAnomalyCount} 次掉缓存
                  </span>
                )}
              </div>
              <div className="kpi-value-row">
                <span className="kpi-value accent-speed">{metrics.cacheHitPct.toFixed(1)}%</span>
              </div>
              <div className="kpi-sub">
                <span>{detail.streamTps != null ? `${detail.streamTps} tok/s` : '-'}</span>
                <span>·</span>
                <span>TTFT {detail.avgTtftSec != null ? `${detail.avgTtftSec}s` : '-'}</span>
              </div>
            </article>

            <article className="kpi-card detail-kpi">
              <div className="kpi-top">
                <span className="kpi-label">触发压缩次数</span>
                <Scissors size={14} className="kpi-icon" />
              </div>
              <div className="kpi-value-row">
                <span className={`kpi-value ${detail.compactionCount > 0 ? 'ctx-compact-active' : ''}`}>
                  {detail.compactionCount}
                </span>
                <span className="kpi-unit">
                  次 / {orderedTurns.length} 推理步
                </span>
              </div>
              <div className="kpi-sub">
                {metrics.avgReduction !== null ? (
                  <span>平均缩减 {metrics.avgReduction.toFixed(1)}%</span>
                ) : (
                  <span>尚未触发压缩</span>
                )}
                {metrics.hasDerived && (
                  <>
                    <span>·</span>
                    <span>派生 +{metrics.childCalls} 步</span>
                  </>
                )}
              </div>
            </article>
          </section>

          {/* Isolated High-Performance Waveform Visualization */}
          <WaveformChartPanel
            sessionId={sessionId}
            orderedTurns={orderedTurns}
            checkpoints={detail.checkpoints}
            compactionCount={detail.compactionCount}
            cacheAnomalyCount={detail.cacheAnomalyCount || 0}
            cacheAnomalyWastedUsd={detail.cacheAnomalyWastedUsd || 0}
            cacheAnomalies={detail.cacheAnomalies || []}
            heavySteps={detail.heavySteps || []}
            childBands={childBands}
            stepToPos={stepToPos}
            cpByBeforeStep={cpByBeforeStep}
            yMaxContext={yMaxContext}
            yTicksContext={yTicksContext}
            maxTurnSec={maxTurnSec}
            refLimit={metrics.refLimit}
            xTickIndices={xTickIndices}
            focusedCp={focusedCp}
            privacyMode={privacyMode}
            onJumpToStep={jumpToStep}
          />

          {/* Unified Derived Sessions Panel (Subagents + run_workflow + Side Conversations) */}
          {detail.childSessions && detail.childSessions.length > 0 && (
            <section className="panel-card" aria-label="关联派生会话合并统计">
              <div className="panel-header" style={{ marginBottom: 12 }}>
                <div className="panel-title-wrap">
                  <h3 className="panel-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Layers size={15} />
                    关联派生会话汇总 ({detail.childSessions.length})
                  </h3>
                  <span className="panel-meta">
                    主从合并总流转 {formatCompactTokens(metrics.combinedTokens)} tokens · 合并估算费用{' '}
                    <strong style={{ color: 'var(--cost)' }}>{formatUsd(metrics.combinedCost)}</strong> ({metrics.combinedCalls} 次调用)
                  </span>
                </div>

                <div className="segmented" role="group" aria-label="派生会话类型筛选">
                  <button
                    type="button"
                    className={`seg-btn ${derivedFilter === 'all' ? 'active' : ''}`}
                    onClick={() => setDerivedFilter('all')}
                  >
                    全部 ({metrics.derivedCounts.total})
                  </button>
                  {metrics.derivedCounts.subagent > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${derivedFilter === 'subagent' ? 'active' : ''}`}
                      onClick={() => setDerivedFilter('subagent')}
                    >
                      子代理 ({metrics.derivedCounts.subagent})
                    </button>
                  )}
                  {metrics.derivedCounts.workflow > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${derivedFilter === 'workflow' ? 'active' : ''}`}
                      onClick={() => setDerivedFilter('workflow')}
                    >
                      工作流 ({metrics.derivedCounts.workflow})
                    </button>
                  )}
                  {metrics.derivedCounts.side_query > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${derivedFilter === 'side_query' ? 'active' : ''}`}
                      onClick={() => setDerivedFilter('side_query')}
                    >
                      侧边对话 ({metrics.derivedCounts.side_query})
                    </button>
                  )}
                </div>
              </div>

              <div className="subagent-list">
                {filteredDerivedSessions.map((child) => {
                  const kind: SessionKind = child.sessionType || 'subagent';
                  const rawChildTitle = privacyMode
                    ? maskSessionTitle(child.conversation_id, kind, child.agentName)
                    : child.title;
                  const childDisplayTitle =
                    rawChildTitle
                      .replace(/^\[(?:子代理|子任务|工作流)\s*·\s*[^\]]+\]\s*/, '')
                      .replace(/^(?:子代理|工作流)\s*·\s*\S+\s+/, '')
                      .replace(/^侧边对话\s+/, '')
                      .trim() || rawChildTitle;
                  return (
                    <button
                      key={child.conversation_id}
                      type="button"
                      className="subagent-row-btn"
                      onClick={() => onOpenSession(child.conversation_id)}
                    >
                      <div className="subagent-row-content">
                        <div className="subagent-row-main">
                          {renderSessionKindTag(kind, kind === 'side_query' ? undefined : child.agentName)}
                          <span className="subagent-title" title={rawChildTitle}>
                            {childDisplayTitle}
                          </span>
                        </div>
                        <div className="subagent-row-stats">
                          <ModelBadge model={child.latestModel} />
                          <span className="mono">{child.calls} 步</span>
                          <span className="mono">{formatCompactTokens(child.totalTokens)}</span>
                          <span className="mono" style={{ color: 'var(--cost)', fontWeight: 600 }}>
                            {formatUsd(child.estimatedCostUsd)}
                          </span>
                        </div>
                      </div>
                      <ChevronRight size={14} className="subagent-row-arrow" />
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Per-turn Detailed Timeline (Defaults to Newest -> Oldest) */}
          <section className="panel-card" aria-label="逐轮调用明细">
            <p role="status" className="sr-only">
              {sortAnnouncement}
            </p>
            <div className="panel-header" style={{ marginBottom: 14 }}>
              <div className="panel-title-wrap">
                <h3 className="panel-title">逐轮调用时序明细</h3>
                <span className="panel-meta">
                  {turnSortDir === 'desc' ? '最新 → 最早' : '最早 → 最新'} · 已渲染 {visibleTurns.length} / {sortedFilteredTurns.length} 步
                </span>
              </div>

              <div className="panel-controls">
                <div className="segmented" role="group" aria-label="轮次筛选">
                  <button
                    type="button"
                    className={`seg-btn ${turnFilter === 'all' ? 'active' : ''}`}
                    onClick={() => handleSelectTurnFilter('all')}
                  >
                    全部 ({orderedTurns.length})
                  </button>
                  {detail.checkpoints.length > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${turnFilter === 'checkpoint' ? 'active' : ''}`}
                      onClick={() => handleSelectTurnFilter('checkpoint')}
                    >
                      仅压缩节点 ({cpStepSet.size})
                    </button>
                  )}
                  {(detail.cacheAnomalies?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${turnFilter === 'anomaly' ? 'active' : ''}`}
                      onClick={() => handleSelectTurnFilter('anomaly')}
                    >
                      异常掉缓存 ({detail.cacheAnomalies?.length})
                    </button>
                  )}
                  {(detail.heavySteps?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      className={`seg-btn ${turnFilter === 'bloat' ? 'active' : ''}`}
                      onClick={() => handleSelectTurnFilter('bloat')}
                    >
                      单步暴涨 ({detail.heavySteps?.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className={`seg-btn ${turnFilter === 'slow' ? 'active' : ''}`}
                    onClick={() => handleSelectTurnFilter('slow')}
                  >
                    高耗时 (&ge;15s)
                  </button>
                </div>

                <button
                  type="button"
                  className="btn-ghost"
                  onClick={handleToggleSortDir}
                  aria-pressed={turnSortDir === 'desc'}
                  title={turnSortDir === 'desc' ? '当前从最新步到最早步排列，点击切换为从最早到最新' : '当前从最早步到最新步排列，点击切换为从最新到最早'}
                >
                  <ArrowUpDown size={13} />
                  <span>{turnSortDir === 'desc' ? '最新优先' : '最早优先'}</span>
                  {turnSortDir === 'desc' ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                </button>

                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setShowTechMeta((v) => !v)}
                  aria-pressed={showTechMeta}
                >
                  <Terminal size={13} />
                  <span>{showTechMeta ? '隐藏元数据' : '调试元数据'}</span>
                </button>
              </div>
            </div>

            <div className="turns-list">
              {visibleTurns.length === 0 ? (
                <div className="empty-cell">当前筛选条件下无匹配轮次</div>
              ) : (
                visibleTurns.map((turn, renderIdx) => {
                  const cpAfter = cpByBeforeStep.get(turn.stepIndex) || null;
                  const isCpHighlighted = Boolean(cpAfter && focusedCp === cpAfter.index);
                  const cpPlacement = cpAfter ? (turnSortDir === 'desc' ? 'before' : 'after') : null;

                  return (
                    <TurnCard
                      key={`${turn.stepIndex}-${turn.idx}`}
                      turn={turn}
                      cpEvent={cpAfter}
                      cpPlacement={cpPlacement}
                      isCpHighlighted={isCpHighlighted}
                      showTechMeta={showTechMeta}
                      privacyMode={privacyMode}
                      deferred={renderIdx >= 8}
                      registerRef={registerTurnRef}
                    />
                  );
                })
              )}
            </div>

            {hasMoreTurns && (
              <div ref={loadMoreSentinelRef} className="turns-load-more">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setVisibleTurnLimit((v) => v + TURN_BATCH_STEP)}
                >
                  <ChevronDown size={14} />
                  <span>
                    加载更多 (+{Math.min(TURN_BATCH_STEP, sortedFilteredTurns.length - visibleTurns.length)} 步)
                  </span>
                </button>
                {sortedFilteredTurns.length - visibleTurns.length > TURN_BATCH_STEP && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setVisibleTurnLimit(sortedFilteredTurns.length)}
                  >
                    <span>展开全部 ({sortedFilteredTurns.length} 步)</span>
                  </button>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </main>
  );
}
