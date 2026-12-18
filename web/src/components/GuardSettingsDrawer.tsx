import React, { useEffect, useRef, useState } from 'react';
import { Shield, X, Check, Cpu, RotateCcw, AlertTriangle } from 'lucide-react';
import { ContextLimitConfig, GuardSettings, formatUsd } from '../types';
import { apiFetch } from '../sidecarBridge';

type LimitTierKey = '256k' | '512k' | '768k' | '1m';

const LIMIT_TIER_OPTIONS: { key: LimitTierKey; label: string; tokens: number }[] = [
  { key: '256k', label: '256K', tokens: 256000 },
  { key: '512k', label: '512K', tokens: 512000 },
  { key: '768k', label: '768K', tokens: 768000 },
  { key: '1m', label: '1M (840K)', tokens: 840000 }
];

function inferTierFromLimit(limit?: number): LimitTierKey {
  if (!limit) return '1m';
  if (limit >= 800000) return '1m';
  if (limit >= 700000) return '768k';
  if (limit >= 480000) return '512k';
  return '256k';
}

interface Props {
  open: boolean;
  focusLimitSeq?: number;
  onClose: () => void;
  onContextLimitUpdated?: (nextConfig: ContextLimitConfig) => void;
}

export default function GuardSettingsDrawer({
  open,
  focusLimitSeq = 0,
  onClose,
  onContextLimitUpdated
}: Props) {
  const [settings, setSettings] = useState<GuardSettings | null>(null);
  const [todayCostUsd, setTodayCostUsd] = useState<number>(0);
  const [contextConfig, setContextConfig] = useState<ContextLimitConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const [selectedTier, setSelectedTier] = useState<LimitTierKey>('1m');
  const [pendingAction, setPendingAction] = useState<
    { action: 'set'; limit: LimitTierKey } | { action: 'restore' } | null
  >(null);
  const [patching, setPatching] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const [patchFeedback, setPatchFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [highlightLimitBox, setHighlightLimitBox] = useState(false);
  const limitSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setPendingAction(null);
      return;
    }
    let active = true;
    apiFetch('/api/guard-settings')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        setSettings(data.settings);
        setTodayCostUsd(Number(data.todayCostUsd || 0));
        const cfg: ContextLimitConfig | null = data.contextConfig || null;
        setContextConfig(cfg);
        if (cfg?.effectiveLimit) {
          setSelectedTier(inferTierFromLimit(cfg.effectiveLimit));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        if (!patching) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, patching]);

  useEffect(() => {
    if (!open || focusLimitSeq <= 0) return;
    setHighlightLimitBox(true);
    const t1 = window.setTimeout(() => {
      limitSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 40);
    const t2 = window.setTimeout(() => setHighlightLimitBox(false), 1400);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [open, focusLimitSeq]);

  if (!open) return null;

  const handleExecuteContextPatch = async () => {
    if (!pendingAction || patching) return;
    setPatching(true);
    setPatchFeedback(null);
    try {
      const payload =
        pendingAction.action === 'restore'
          ? { action: 'restore', confirmed: true }
          : { action: 'set', limit: pendingAction.limit, confirmed: true };
      const res = await apiFetch('/api/context-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setPatchFeedback({
          ok: false,
          text: data?.error || `写入失败（HTTP ${res.status}）`
        });
        return;
      }
      if (data.contextConfig) {
        setContextConfig(data.contextConfig);
        setSelectedTier(inferTierFromLimit(data.contextConfig.effectiveLimit));
        onContextLimitUpdated?.(data.contextConfig);
      }
      if (data.settings) {
        setSettings(data.settings);
      }
      setRestartRequired(true);
      setPendingAction(null);
      setPatchFeedback({
        ok: true,
        text:
          pendingAction.action === 'restore'
            ? `已恢复本地 language_server 为官方默认基线（${data.contextConfig?.label || '默认'}）。请手动完全退出并重启 Antigravity 客户端生效。`
            : `已将本地 language_server 上下文上限写入为 ${data.contextConfig?.label || pendingAction.limit.toUpperCase()}。请手动完全退出并重启 Antigravity 客户端生效。`
      });
    } catch (err) {
      setPatchFeedback({
        ok: false,
        text: err instanceof Error ? err.message : '请求本地服务失败'
      });
    } finally {
      setPatching(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    setSavedNotice(false);
    try {
      const res = await apiFetch('/api/guard-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings)
      });
      if (res.ok) {
        const data = await res.json();
        setSettings(data.settings);
        setSavedNotice(true);
        setTimeout(() => setSavedNotice(false), 2200);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="panel-card guard-drawer" aria-label="守卫与预算设置">
      <div className="panel-header" style={{ marginBottom: 12 }}>
        <div className="panel-title-wrap">
          <h2 className="panel-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Shield size={15} />
            预算与上下文守卫设置
          </h2>
          <span className="panel-meta">
            今日支出 <strong className="mono">{formatUsd(todayCostUsd)}</strong> · 当前上限{' '}
            <strong className="mono">{contextConfig?.label || '256K'}</strong>
          </span>
        </div>
        <button
          type="button"
          className="btn-ghost btn-icon"
          disabled={patching}
          onClick={onClose}
          title="关闭守卫设置"
        >
          <X size={14} />
        </button>
      </div>

      {!settings ? (
        <div className="empty-cell" style={{ padding: '16px 0' }}>
          正在读取插件守卫配置...
        </div>
      ) : (
        <form className="guard-form" onSubmit={handleSave}>
          <div className="guard-grid">
            <div className="guard-field">
              <div className="guard-label-row">
                <input
                  id="guard-wm-enabled"
                  type="checkbox"
                  className="ui-checkbox"
                  title="启用或关闭上下文高水位提醒"
                  aria-label="启用上下文高水位提醒"
                  checked={settings.watermarkAlertEnabled}
                  onChange={(e) =>
                    setSettings({ ...settings, watermarkAlertEnabled: e.target.checked })
                  }
                />
                <label className="guard-label" htmlFor="guard-wm-pct">
                  高水位提醒阈值 (%)
                </label>
              </div>
              <input
                id="guard-wm-pct"
                type="number"
                min={50}
                max={99}
                step={1}
                disabled={!settings.watermarkAlertEnabled}
                className="guard-input"
                value={settings.watermarkThresholdPct}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    watermarkThresholdPct: Number(e.target.value) || 85
                  })
                }
              />
            </div>

            <div className="guard-field">
              <label className="guard-label" htmlFor="guard-daily-usd">
                每日预算上限 (USD, 0=关闭)
              </label>
              <input
                id="guard-daily-usd"
                type="number"
                min={0}
                step={0.5}
                className="guard-input"
                value={settings.dailyBudgetUsd}
                onChange={(e) =>
                  setSettings({ ...settings, dailyBudgetUsd: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </div>

            <div className="guard-field">
              <label className="guard-label" htmlFor="guard-session-usd">
                单会话预算上限 (USD, 0=关闭)
              </label>
              <input
                id="guard-session-usd"
                type="number"
                min={0}
                step={0.5}
                className="guard-input"
                value={settings.sessionBudgetUsd}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    sessionBudgetUsd: Math.max(0, Number(e.target.value) || 0)
                  })
                }
              />
            </div>

            <div className="guard-field">
              <label className="guard-label" htmlFor="guard-gate-mode">
                超预算处置模式
              </label>
              <select
                id="guard-gate-mode"
                className="guard-input"
                value={settings.budgetGateMode}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    budgetGateMode: e.target.value === 'ask' ? 'ask' : 'warn'
                  })
                }
              >
                <option value="warn">仅内联提醒</option>
                <option value="ask">执行前弹窗确认</option>
              </select>
            </div>
          </div>

          <div className="guard-foot">
            <label className="guard-check" htmlFor="guard-limit-watch">
              <input
                id="guard-limit-watch"
                type="checkbox"
                className="ui-checkbox"
                checked={settings.limitWatchEnabled}
                onChange={(e) =>
                  setSettings({ ...settings, limitWatchEnabled: e.target.checked })
                }
              />
              <span>
                新会话自动巡检上限是否被客户端更新重置回 256K
                {settings.expectedContextLimit
                  ? `（基线 ${Math.round(settings.expectedContextLimit / 1000)}K）`
                  : ''}
              </span>
            </label>

            <div className="guard-actions">
              {savedNotice && (
                <span className="guard-saved">
                  <Check size={13} /> 已保存
                </span>
              )}
              <button type="submit" className="btn-primary-sm" disabled={saving}>
                {saving ? '保存中...' : '保存配置'}
              </button>
            </div>
          </div>
        </form>
      )}

      <div
        ref={limitSectionRef}
        className={`guard-limit-section ${highlightLimitBox ? 'highlighted' : ''}`}
      >
        <div className="guard-limit-head">
          <div className="guard-limit-title-row">
            <span className="guard-limit-title">
              <Cpu size={14} />
              客户端上下文上限补丁
            </span>
            <span className={`limit-pill ${contextConfig?.cloudOverrideBypassed ? 'bypassed' : ''}`}>
              {contextConfig?.cloudOverrideBypassed
                ? `本地补丁 · ${contextConfig.label}`
                : `官方基线 · ${contextConfig?.label || '256K'}`}
            </span>
            {restartRequired && (
              <span className="quota-stale-pill">待手动重启客户端生效</span>
            )}
          </div>
          <span className="panel-meta">
            支持运行态原子写入并保留同版本备份，修改后手动重启 Antigravity 即可生效
          </span>
        </div>

        <div className="guard-limit-controls">
          <div className="segmented" role="group" aria-label="目标上下文上限档位">
            {LIMIT_TIER_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className={`seg-btn ${selectedTier === opt.key ? 'active' : ''}`}
                disabled={patching}
                onClick={() => {
                  setSelectedTier(opt.key);
                  if (pendingAction?.action === 'set') {
                    setPendingAction({ action: 'set', limit: opt.key });
                  }
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="guard-limit-btns">
            <button
              type="button"
              className="btn-ghost guard-patch-btn"
              disabled={patching}
              onClick={() => {
                setPatchFeedback(null);
                setPendingAction({ action: 'set', limit: selectedTier });
              }}
            >
              写入所选档位
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={patching}
              onClick={() => {
                setPatchFeedback(null);
                setPendingAction({ action: 'restore' });
              }}
            >
              <RotateCcw size={13} />
              <span>恢复官方默认</span>
            </button>
          </div>
        </div>

        {pendingAction && (
          <div className="guard-confirm-bar" role="region" aria-label="修改客户端二进制二次确认">
            <div className="guard-confirm-text">
              <AlertTriangle size={14} className="guard-confirm-icon" />
              <span>
                {pendingAction.action === 'restore'
                  ? '确认将本地 language_server 二进制恢复为官方默认上下文基线？恢复后需手动完全退出并重启 Antigravity 客户端生效。'
                  : `确认将本地 language_server 二进制上下文上限修改为 ${LIMIT_TIER_OPTIONS.find((o) => o.key === pendingAction.limit)?.label || pendingAction.limit}（自动保留 .backup_128k 备份）？写入后需手动完全退出并重启 Antigravity 客户端生效。`}
              </span>
            </div>
            <div className="guard-confirm-actions">
              <button
                type="button"
                className="btn-ghost"
                disabled={patching}
                onClick={() => setPendingAction(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary-sm"
                disabled={patching}
                onClick={handleExecuteContextPatch}
              >
                {patching
                  ? '写入中...'
                  : pendingAction.action === 'restore'
                    ? '确认恢复'
                    : '确认写入'}
              </button>
            </div>
          </div>
        )}

        {patchFeedback && (
          <div
            className={`guard-patch-feedback ${patchFeedback.ok ? 'ok' : 'err'}`}
            role="status"
          >
            {patchFeedback.ok ? <Check size={14} /> : <AlertTriangle size={14} />}
            <span>{patchFeedback.text}</span>
          </div>
        )}
      </div>
    </section>
  );
}
