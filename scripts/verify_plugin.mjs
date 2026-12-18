#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function verifyManifestsAndCore() {
  const allowedPluginKeys = new Set([
    'name',
    'description',
    'logo',
    'suggestedPrompts',
    'displayName',
    'version',
    'author',
    'homepage',
    'repository',
    'disabled'
  ]);

  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  for (const key of Object.keys(pluginJson)) {
    assert.ok(allowedPluginKeys.has(key), `plugin.json 包含未允许顶层字段: ${key}`);
  }
  assert.equal(pluginJson.name, 'antigravity-token-manager');
  assert.match(String(pluginJson.version || ''), /^\d+\.\d+\.\d+$/, 'plugin.json version 需为语义化版本号');
  assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length <= 3);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, pluginJson.logo)), 'logo 文件缺失');

  const sidecarJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'token-monitor', 'sidecar.json'), 'utf8')
  );
  assert.equal(sidecarJson.has_web_ui, true);
  assert.equal(sidecarJson.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

  const mcpJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers?.telemetry, 'mcp_config.json 缺少 telemetry 服务定义');

  const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooksJson['context-limit-watchdog']?.SessionStart?.length > 0, 'hooks.json 缺少 SessionStart');
  assert.ok(hooksJson['budget-tool-gate']?.PreToolUse?.length > 0, 'hooks.json 缺少 PreToolUse');
  assert.ok(hooksJson['tool-bloat-tracer']?.PostToolUse?.length > 0, 'hooks.json 缺少 PostToolUse');
  assert.ok(hooksJson['context-watermark-guard']?.PostInvocation?.length > 0, 'hooks.json 缺少 PostInvocation');
  for (const [hookName, spec] of Object.entries(hooksJson)) {
    if (spec.enabled !== undefined) {
      assert.equal(typeof spec.enabled, 'boolean', `hooks.json ${hookName}.enabled 必须为布尔值`);
    }
    const flatHandlers = [
      ...(spec.SessionStart || []),
      ...(spec.PreInvocation || []),
      ...(spec.PostInvocation || []),
      ...(spec.Stop || []),
      ...(spec.PreToolUse || []).flatMap((g) => g.hooks || []),
      ...(spec.PostToolUse || []).flatMap((g) => g.hooks || [])
    ];
    for (const h of flatHandlers) {
      const m = String(h.command || '').match(/\.\/hooks\/[a-zA-Z0-9._-]+\.mjs/);
      assert.ok(m && fs.existsSync(path.join(REPO_ROOT, m[0])), `Hook 脚本不存在: ${h.command}`);
    }
  }

  const rulesMdPath = path.join(REPO_ROOT, 'rules', 'AGENTS.md');
  assert.ok(fs.existsSync(rulesMdPath), 'rules/AGENTS.md 缺失');
  const rulesMd = fs.readFileSync(rulesMdPath, 'utf8');
  assert.ok(
    rulesMd.includes('sidecar://antigravity-token-manager/token-monitor/'),
    'rules/AGENTS.md 缺少右侧监控面板 sidecar:// 链接规范'
  );
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, 'skills', 'antigravity-token-manager', 'SKILL.md')),
    'SKILL.md 缺失'
  );

  // Verify dual-directory script & pricing physical copy parity (AGENTS.md §4.4)
  const scriptsDir = path.join(REPO_ROOT, 'scripts');
  const skillScriptsDir = path.join(REPO_ROOT, 'skills', 'antigravity-token-manager', 'scripts');
  const syncedFiles = fs
    .readdirSync(scriptsDir)
    .filter((f) => f.endsWith('.py') || f === 'gemini_pricing.json');
  assert.ok(syncedFiles.length >= 8, 'scripts/ 下 Python 与定价文件数量异常');
  for (const name of syncedFiles) {
    const srcPath = path.join(scriptsDir, name);
    const dstPath = path.join(skillScriptsDir, name);
    assert.ok(fs.existsSync(dstPath), `skills 副本目录缺失文件: ${name}`);
    assert.equal(
      sha256File(srcPath),
      sha256File(dstPath),
      `scripts/${name} 与 skills/antigravity-token-manager/scripts/${name} 内容未同步`
    );
  }

  // Verify JS <-> Python model enum parity, pricing parity, v2.38 model resolution & cache anomaly detector
  const {
    FALLBACK_PRICING,
    MODEL_ENUM_INFO,
    detectSessionCacheAnomalies,
    formatLimitLabel,
    resolveModelWithTier
  } = await import('../core/telemetry.mjs');

  const pricingPy = fs.readFileSync(path.join(scriptsDir, 'pricing.py'), 'utf8');
  const enumMapBlock = pricingPy.split('MODEL_ENUM_DISPLAY_MAP')[1]?.split('}')[0] || '';
  const pyEnumIds = new Set([...enumMapBlock.matchAll(/^\s*(\d+)\s*:/gm)].map((m) => Number(m[1])));
  const jsEnumIds = new Set(Object.keys(MODEL_ENUM_INFO).map(Number));
  const missingInPy = [...jsEnumIds].filter((id) => !pyEnumIds.has(id));
  const missingInJs = [...pyEnumIds].filter((id) => !jsEnumIds.has(id));
  assert.deepEqual(missingInPy, [], `MODEL_ENUM_INFO 存在未同步至 pricing.py 的枚举: ${missingInPy.join(',')}`);
  assert.deepEqual(missingInJs, [], `pricing.py 存在未同步至 telemetry.mjs 的枚举: ${missingInJs.join(',')}`);

  const pricingJson = JSON.parse(fs.readFileSync(path.join(scriptsDir, 'gemini_pricing.json'), 'utf8'));
  for (const key of Object.keys(FALLBACK_PRICING)) {
    assert.ok(pricingJson[key], `FALLBACK_PRICING 模型 ${key} 未同步至 gemini_pricing.json`);
  }

  // Verify v2.38.0 & multi-tier model resolution
  assert.equal(resolveModelWithTier('gemini-4-carbon', 1438).model, 'gemini-4-carbon (Low)');
  assert.equal(resolveModelWithTier('gemini-4-hydrogen', 1527).model, 'gemini-4-hydrogen (Low)');
  assert.equal(resolveModelWithTier('gemini-4-hydrogen-tiered-xhigh', 1531).model, 'gemini-4-hydrogen-tiered (XHigh)');
  assert.equal(resolveModelWithTier('gemini-4-neon', 1534).model, 'gemini-4-neon (Low)');
  assert.equal(resolveModelWithTier('gemini-pro-orchestrator-argon', 1681).model, 'gemini-pro-orchestrator (Argon)');
  assert.equal(resolveModelWithTier('gemini-pro-orchestrator-neon-xhigh', null).model, 'gemini-pro-orchestrator (Neon · XHigh)');
  assert.equal(formatLimitLabel(840000), '1M (840K)');
  assert.equal(formatLimitLabel(512000), '512K');

  // Verify cache anomaly detector (detects short-gap cache clear, ignores post-compaction & >180s TTL expiry)
  const anomalyCheck = detectSessionCacheAnomalies(
    [
      { stepIndex: 1, timestampMs: 1_000, model: 'gemini-4-carbon (High)', inputTokens: 2_000, cacheReadTokens: 38_000 },
      { stepIndex: 4, timestampMs: 25_000, model: 'gemini-4-carbon (High)', inputTokens: 42_000, cacheReadTokens: 0 },
      { stepIndex: 8, timestampMs: 40_000, model: 'gemini-4-carbon (High)', inputTokens: 3_000, cacheReadTokens: 40_000 },
      { stepIndex: 12, timestampMs: 55_000, model: 'gemini-4-carbon (High)', inputTokens: 15_000, cacheReadTokens: 0 },
      { stepIndex: 15, timestampMs: 300_000, model: 'gemini-4-carbon (High)', inputTokens: 20_000, cacheReadTokens: 0 }
    ],
    [{ stepIndex: 10 }]
  );
  assert.equal(anomalyCheck.count, 1, '缓存异常检测器应仅命中非压缩、短间隔的清零轮次');
  assert.equal(anomalyCheck.list[0].kind, 'cleared');
  assert.equal(anomalyCheck.list[0].stepIndex, 4);

  // Verify built web/dist assets exist on disk
  const distDir = path.join(REPO_ROOT, 'web', 'dist');
  const distHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const assetRefs = [...distHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assetRefs.length >= 1, 'web/dist/index.html 缺少打包资源引用');
  for (const ref of assetRefs) {
    assert.ok(fs.existsSync(path.join(distDir, ref.replace(/^\//, ''))), `打包产物文件缺失: ${ref}`);
  }

  console.log(`[PASS] 1/4 Manifest、双目录脚本同源(${syncedFiles.length}项)、模型枚举(${jsEnumIds.size}项)与构建产物校验通过`);
  return pluginJson;
}

function buildMockLanguageServerBinary() {
  const header = Buffer.alloc(4096, 0x4d);
  const sameModel =
    '"CASCADE_USE_EXPERIMENT_CHECKPOINTER": "{\\n    \\"strategy\\": \\"CHECKPOINT_STRATEGY_SAME_MODEL\\",\\n    \\"max_token_limit\\"';
  const singlePrompt =
    '"CASCADE_USE_EXPERIMENT_CHECKPOINTER": "{\\n    \\"strategy\\": \\"CHECKPOINT_STRATEGY_SINGLE_PROMPT\\",\\n    \\"max_token_limit\\"';
  const jsonSection = Buffer.from(
    [
      `${singlePrompt}: \\"128000\\"`,
      `"MODEL_PLACEHOLDER_M322": {\n      ${sameModel}: \\"256000\\"`,
      `"MODEL_PLACEHOLDER_M420": {\n      ${sameModel}: \\"512000\\"`,
      `"MODEL_PLACEHOLDER_M465": {\n      ${sameModel}: \\"512000\\"`
    ].join('\n'),
    'utf8'
  );
  const lim256 = Buffer.alloc(4);
  lim256.writeUInt32LE(256000, 0);
  const p1 = Buffer.concat([
    Buffer.from([0x8b, 0x54, 0x24, 0x4c, 0x81, 0xfa]),
    lim256,
    Buffer.from([0xbe]),
    lim256,
    Buffer.from([0x0f, 0x42, 0xf2, 0x89, 0x74, 0x24, 0x50, 0x8b, 0x54, 0x24, 0x5c])
  ]);
  const p2 = Buffer.concat([
    Buffer.from([0x83, 0x7a, 0x14, 0x00, 0x7f, 0x07, 0xc7, 0x40, 0x0c]),
    lim256,
    Buffer.from([0x31, 0xdb, 0x31, 0xc9])
  ]);
  const p3 = Buffer.from([
    0x84, 0xdb, 0x74, 0x29,
    0x48, 0x8b, 0x54, 0x24, 0x38, 0x4c, 0x8b, 0x42, 0x10,
    0x48, 0x8b, 0x42, 0x18, 0x49, 0x8b, 0x50, 0x38
  ]);
  const p4 = Buffer.from([
    0x48, 0x8b, 0x52, 0x40, 0x48, 0x8b, 0x32, 0xff, 0xd6, 0x84, 0xc0,
    0x0f, 0x84, 0x87, 0x00, 0x00, 0x00,
    0x48, 0x8b, 0x44, 0x24, 0x60, 0x48, 0x8b, 0x50, 0x48, 0x48, 0x8b, 0x0a
  ]);
  return Buffer.concat([header, jsonSection, Buffer.alloc(16, 0), p1, p2, p3, p4]);
}

async function verifySidecarServer() {
  const port = await getFreePort();
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-token-sidecar-test-'));
  const mockLsPath = path.join(tmpDataDir, 'mock_language_server.exe');
  fs.writeFileSync(mockLsPath, buildMockLanguageServerBinary());
  const sidecarDir = path.join(REPO_ROOT, 'sidecars', 'token-monitor');
  const child = spawn(process.execPath, ['../../web/server.js'], {
    cwd: sidecarDir,
    env: {
      ...process.env,
      PLUGIN_DATA: tmpDataDir,
      ANTIGRAVITY_LS_BINARY_PATH: mockLsPath,
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
      ANTIGRAVITY_TOKEN_SIDECAR: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) {
          const data = await res.json();
          assert.equal(data.ok, true);
          assert.equal(data.sidecar, true);
          assert.equal(data.port, port);
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(healthy, 'Sidecar HTTP 服务未能在超时内启动');

    const [
      htmlRes,
      preloadRes,
      metaStubRes,
      verRes,
      dashRes,
      ovCustomRes,
      hmRes,
      sessRes,
      wsRes,
      guardRes,
      quotaRes,
      notFoundSessRes
    ] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/`),
      fetch(`http://127.0.0.1:${port}/preload.js`),
      fetch(`http://127.0.0.1:${port}/_sidecar/get-conversation-metadata`),
      fetch(`http://127.0.0.1:${port}/api/version`),
      fetch(`http://127.0.0.1:${port}/api/dashboard?range=7d&pageSize=10&includeHeatmap=1`),
      fetch(`http://127.0.0.1:${port}/api/overview?start=2026-11-01&end=2026-11-07`),
      fetch(`http://127.0.0.1:${port}/api/heatmap`),
      fetch(`http://127.0.0.1:${port}/api/sessions?range=7d&pageSize=10`),
      fetch(`http://127.0.0.1:${port}/api/workspaces?range=7d`),
      fetch(`http://127.0.0.1:${port}/api/guard-settings`),
      fetch(`http://127.0.0.1:${port}/api/quota`),
      fetch(`http://127.0.0.1:${port}/api/sessions/non-existent-session-0000`)
    ]);

    assert.equal(htmlRes.status, 200);
    assert.equal(preloadRes.status, 200);
    assert.equal(metaStubRes.status, 200);
    assert.equal(verRes.status, 200);
    assert.equal(dashRes.status, 200);
    assert.equal(ovCustomRes.status, 200);
    assert.equal(hmRes.status, 200);
    assert.equal(sessRes.status, 200);
    assert.equal(wsRes.status, 200);
    assert.equal(guardRes.status, 200);
    assert.equal(quotaRes.status, 200);
    assert.equal(notFoundSessRes.status, 404);

    // Verify self-contained inlined HTML bundle (no leftover /assets/* external links in sidecar view)
    const renderedHtml = await htmlRes.text();
    assert.ok(renderedHtml.includes('<div id="root"></div>'), 'Sidecar 根 HTML 缺少挂载根节点');
    assert.ok(!renderedHtml.includes('src="/preload.js"'), 'Sidecar 根 HTML 未内联 preload.js');
    assert.ok(!/src="\/assets\/[^"]+\.js"/.test(renderedHtml), 'Sidecar 根 HTML 未内联 JS 产物');
    assert.ok(!/href="\/assets\/[^"]+\.css"/.test(renderedHtml), 'Sidecar 根 HTML 未内联 CSS 产物');

    const verData = await verRes.json();
    assert.equal(typeof verData.version, 'number');
    assert.match(String(verData.dateKey || ''), /^\d{4}-\d{2}-\d{2}$/);

    const dashData = await dashRes.json();
    assert.equal(typeof dashData.version, 'number');
    assert.ok(dashData.overview?.contextConfig && typeof dashData.overview.contextConfig.effectiveLimit === 'number');
    assert.ok(Array.isArray(dashData.overview.workspaceBreakdown));
    assert.equal(typeof dashData.overview.totalCacheAnomalies, 'number');
    assert.ok(Array.isArray(dashData.sessions));
    assert.equal(typeof dashData.total, 'number');
    assert.ok(Array.isArray(dashData.heatmap?.hourlyMatrix) && dashData.heatmap.hourlyMatrix.length === 7);
    assert.equal(dashData.heatmap.hourlyMatrix[0].length, 24);

    const ovCustom = await ovCustomRes.json();
    assert.equal(ovCustom.range, 'custom');
    assert.equal(ovCustom.dateFrom, '2026-11-01');
    assert.equal(ovCustom.dateTo, '2026-11-07');

    // Verify POST /api/guard-settings roundtrip in isolated PLUGIN_DATA
    const postGuardRes = await fetch(`http://127.0.0.1:${port}/api/guard-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        watermarkThresholdPct: 40, // Should clamp to minimum 50
        expectedContextLimit: 840000,
        dailyBudgetUsd: 15.5,
        budgetGateMode: 'ask'
      })
    });
    assert.equal(postGuardRes.status, 200);
    const postGuardData = await postGuardRes.json();
    assert.equal(postGuardData.ok, true);
    assert.equal(postGuardData.settings.watermarkThresholdPct, 50);
    assert.equal(postGuardData.settings.expectedContextLimit, 840000);
    assert.equal(postGuardData.settings.dailyBudgetUsd, 15.5);
    assert.equal(postGuardData.settings.budgetGateMode, 'ask');

    // Verify /api/context-limit security guards & patch/restore roundtrip on isolated mock binary
    const csrfLimitRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Origin': 'https://evil.example',
        'X-Antigravity-Client': '1'
      },
      body: JSON.stringify({ action: 'set', limit: '1m', confirmed: true })
    });
    assert.equal(csrfLimitRes.status, 403, '跨源 Origin 修改请求必须返回 403');

    const nullOriginSpoofRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Origin': 'null',
        'X-Sidecar-Token': 'forged-token',
        'X-Antigravity-Client': '1'
      },
      body: JSON.stringify({ action: 'set', limit: '1m', confirmed: true })
    });
    assert.equal(nullOriginSpoofRes.status, 403, '无宿主令牌时伪造 Origin: null 修改请求必须返回 403');

    const missingHeaderRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ action: 'set', limit: '1m', confirmed: true })
    });
    assert.equal(missingHeaderRes.status, 403, '缺少 X-Antigravity-Client 的修改请求必须返回 403');

    const unconfirmedRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Antigravity-Client': '1'
      },
      body: JSON.stringify({ action: 'set', limit: '1m', confirmed: false })
    });
    assert.equal(unconfirmedRes.status, 400, '未确认的修改请求必须返回 400');

    const patch1mRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Antigravity-Client': '1'
      },
      body: JSON.stringify({ action: 'set', limit: '1m', confirmed: true })
    });
    assert.equal(patch1mRes.status, 200);
    const patch1mData = await patch1mRes.json();
    assert.equal(patch1mData.ok, true);
    assert.equal(patch1mData.restartRequired, true);
    assert.equal(patch1mData.contextConfig.effectiveLimit, 840000);
    assert.equal(patch1mData.contextConfig.label, '1M (840K)');
    assert.equal(patch1mData.contextConfig.cloudOverrideBypassed, true);
    assert.equal(patch1mData.settings.expectedContextLimit, 840000);
    assert.ok(fs.existsSync(`${mockLsPath}.backup_128k`), '补丁写入后应自动创建 .backup_128k 备份');

    const restoreRes = await fetch(`http://127.0.0.1:${port}/api/context-limit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Antigravity-Client': '1'
      },
      body: JSON.stringify({ action: 'restore', confirmed: true })
    });
    assert.equal(restoreRes.status, 200);
    const restoreData = await restoreRes.json();
    assert.equal(restoreData.ok, true);
    assert.equal(restoreData.contextConfig.effectiveLimit, 512000);
    assert.equal(restoreData.contextConfig.cloudOverrideBypassed, false);
    assert.equal(restoreData.settings.expectedContextLimit, null);

    // Verify /api/sessions/:id detail endpoint when sessions exist
    const firstSessionId = dashData.sessions[0]?.conversation_id;
    if (firstSessionId) {
      const detailRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(firstSessionId)}`);
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.equal(detail.conversation_id, firstSessionId);
      assert.ok(Array.isArray(detail.generations));
      assert.ok(Array.isArray(detail.checkpoints));
      assert.ok(Array.isArray(detail.cacheAnomalies));
    }

    const quota = await quotaRes.json();
    assert.equal(typeof quota.available, 'boolean');
    assert.ok(['live', 'stale', 'offline'].includes(quota.status));
    assert.ok(Array.isArray(quota.groups));

    // Verify SSE handshake & MAX_SSE_CLIENTS=3 pool eviction without deadlock
    const sseControllers = Array.from({ length: 4 }, () => new AbortController());
    try {
      const sseResponses = await Promise.all(
        sseControllers.map((c) => fetch(`http://127.0.0.1:${port}/api/events`, { signal: c.signal }))
      );
      for (const r of sseResponses) {
        assert.equal(r.status, 200);
        assert.ok((r.headers.get('content-type') || '').includes('text/event-stream'));
      }
      const reader = sseResponses[3].body.getReader();
      const { value } = await reader.read();
      const firstChunk = new TextDecoder().decode(value);
      assert.ok(firstChunk.includes('"type":"connected"'), 'SSE 首包未返回 connected 事件');
      reader.releaseLock();
    } finally {
      for (const c of sseControllers) c.abort();
    }

    console.log(`[PASS] 2/4 Sidecar HTTP/内联HTML/Dashboard/SSE池 校验通过 (port=${port}, limit=${dashData.overview.contextConfig.label})`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function verifyMcpServer(expectedPluginVersion) {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-token-mcp-test-'));
  const child = spawn(process.execPath, ['./mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: { ...process.env, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: tmpDataDir },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP RPC 超时: ${method}`)), 30000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'verify-plugin', version: '1.0.0' }
    });
    assert.equal(init.result.serverInfo.name, 'antigravity-token-manager');
    assert.equal(
      init.result.serverInfo.version,
      expectedPluginVersion,
      `mcp/server.mjs SERVER_INFO.version (${init.result.serverInfo.version}) 与 plugin.json (${expectedPluginVersion}) 不一致`
    );

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const pingRes = await rpc(2, 'ping', {});
    assert.deepEqual(pingRes.result, {});

    const unknownMethodRes = await rpc(3, 'unknown/method', {});
    assert.equal(unknownMethodRes.error?.code, -32601);

    const list = await rpc(4, 'tools/list', {});
    const toolNames = list.result.tools.map((t) => t.name);
    const expectedTools = [
      'token_get_overview',
      'token_get_session_audit',
      'token_get_context_limit',
      'token_get_daily_report',
      'token_find_heavy_steps',
      'token_get_quota',
      'token_get_guard_settings',
      'token_set_guard_config'
    ];
    assert.equal(toolNames.length, expectedTools.length, `MCP 工具总数预期为 ${expectedTools.length}`);
    for (const name of toolNames) {
      const fullName = `mcp_antigravity-token-manager_telemetry_${name}`;
      assert.ok(fullName.length <= 64, `MCP 完整工具名超过 64 字符上限 (${fullName.length}): ${fullName}`);
      assert.match(fullName, /^[a-zA-Z_][a-zA-Z0-9_-]*$/, `MCP 完整工具名含非法字符: ${fullName}`);
    }
    for (const expected of expectedTools) {
      assert.ok(toolNames.includes(expected), `MCP 缺少工具: ${expected}`);
    }

    // Tool 1: token_get_context_limit (including v2.40+ schemaVersion=3 when binary detected)
    const limitRes = await rpc(5, 'tools/call', { name: 'token_get_context_limit', arguments: {} });
    assert.equal(limitRes.result.isError, false);
    const limitPayload = JSON.parse(limitRes.result.content[0].text);
    assert.equal(typeof limitPayload.effectiveLimit, 'number');
    assert.equal(typeof limitPayload.cloudOverrideBypassed, 'boolean');
    if (limitPayload.detected) {
      assert.equal(limitPayload.schemaVersion, 3);
    }

    // Tool 2: token_get_overview (7d + custom start_date/end_date + invalid date guard)
    const ovRes = await rpc(6, 'tools/call', { name: 'token_get_overview', arguments: { range: '7d' } });
    assert.equal(ovRes.result.isError, false);
    const ovPayload = JSON.parse(ovRes.result.content[0].text);
    assert.equal(typeof ovPayload.totalCalls, 'number');
    assert.equal(typeof ovPayload.totalCacheAnomalies, 'number');
    assert.ok(Array.isArray(ovPayload.workspaceBreakdown));

    const ovCustomRes = await rpc(7, 'tools/call', {
      name: 'token_get_overview',
      arguments: { start_date: '2026-11-01', end_date: '2026-11-07' }
    });
    assert.equal(ovCustomRes.result.isError, false);
    const ovCustomPayload = JSON.parse(ovCustomRes.result.content[0].text);
    assert.equal(ovCustomPayload.range, 'custom');

    const ovBadDateRes = await rpc(8, 'tools/call', {
      name: 'token_get_overview',
      arguments: { date: '2026/11/01' }
    });
    assert.equal(ovBadDateRes.result.isError, true);

    // Tool 3: token_get_daily_report
    const reportRes = await rpc(9, 'tools/call', { name: 'token_get_daily_report', arguments: { weekly: true } });
    assert.equal(reportRes.result.isError, false);
    const reportPayload = JSON.parse(reportRes.result.content[0].text);
    assert.equal(reportPayload.reportType, 'weekly');
    assert.ok(Array.isArray(reportPayload.workspaceBreakdown));

    // Tool 4 & 5: token_set_guard_config + token_get_guard_settings roundtrip in isolated PLUGIN_DATA
    const setGuardRes = await rpc(10, 'tools/call', {
      name: 'token_set_guard_config',
      arguments: {
        watermark_alert_enabled: true,
        watermark_threshold_pct: 80,
        limit_watch_enabled: true,
        expected_context_limit: 840000,
        daily_budget_usd: 12.5,
        session_budget_usd: 2.25,
        budget_gate_mode: 'ask'
      }
    });
    assert.equal(setGuardRes.result.isError, false);
    const setGuardPayload = JSON.parse(setGuardRes.result.content[0].text);
    assert.equal(setGuardPayload.ok, true);
    assert.equal(setGuardPayload.settings.expectedContextLimit, 840000);
    assert.equal(setGuardPayload.settings.budgetGateMode, 'ask');

    const guardRes = await rpc(11, 'tools/call', { name: 'token_get_guard_settings', arguments: {} });
    assert.equal(guardRes.result.isError, false);
    const guardPayload = JSON.parse(guardRes.result.content[0].text);
    assert.equal(guardPayload.settings.watermarkThresholdPct, 80);
    assert.equal(guardPayload.settings.dailyBudgetUsd, 12.5);
    assert.equal(guardPayload.settings.sessionBudgetUsd, 2.25);
    assert.equal(typeof guardPayload.todayCostUsd, 'number');

    // Tool 6: token_get_quota
    const quotaMcpRes = await rpc(12, 'tools/call', { name: 'token_get_quota', arguments: {} });
    assert.equal(quotaMcpRes.result.isError, false);
    const quotaMcpPayload = JSON.parse(quotaMcpRes.result.content[0].text);
    assert.equal(typeof quotaMcpPayload.available, 'boolean');
    assert.ok(Array.isArray(quotaMcpPayload.groups));

    // Tool 7 & 8: token_get_session_audit + token_find_heavy_steps
    let auditedId = null;
    if (ovPayload.activeSessions && ovPayload.activeSessions.length > 0) {
      auditedId = ovPayload.activeSessions[0].conversation_id;
      const auditRes = await rpc(13, 'tools/call', {
        name: 'token_get_session_audit',
        arguments: { conversation_id: auditedId.slice(0, 8), include_turns: false }
      });
      assert.equal(auditRes.result.isError, false);
      const auditPayload = JSON.parse(auditRes.result.content[0].text);
      assert.equal(auditPayload.conversation_id, auditedId);
      assert.ok(auditPayload.combinedTotals && typeof auditPayload.combinedTotals.totalTokens === 'number');
      assert.ok(Array.isArray(auditPayload.cacheAnomalies));

      const heavyRes = await rpc(14, 'tools/call', {
        name: 'token_find_heavy_steps',
        arguments: { conversation_id: auditedId.slice(0, 8), min_delta_tokens: 10000, top_n: 5 }
      });
      assert.equal(heavyRes.result.isError, false);
      const heavyPayload = JSON.parse(heavyRes.result.content[0].text);
      assert.equal(heavyPayload.conversation_id, auditedId);
      assert.ok(Array.isArray(heavyPayload.heavySteps));
    }

    console.log(`[PASS] 3/4 MCP Stdio ${toolNames.length} 工具全链路校验通过 (v${expectedPluginVersion}, sessions=${ovPayload.totalSessions}, workspaces=${ovPayload.workspaceBreakdown.length}, audited=${auditedId ? auditedId.slice(0, 8) : 'none'})`);
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function runHookScript(relScript, payload, dataDir) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(process.execPath, [relScript], {
      cwd: REPO_ROOT,
      env: { ...process.env, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: dataDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`Hook ${relScript} 退出码非 0: ${code}`));
      else resolve({ json: JSON.parse(out.trim()), elapsedMs: Date.now() - start });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function verifyHook() {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-token-hook-test-'));
  try {
    // 1. SessionStart limit watchdog: simulate expected limit higher than actual (or normal baseline)
    fs.writeFileSync(
      path.join(tmpDataDir, 'settings.json'),
      JSON.stringify({ limitWatchEnabled: true, expectedContextLimit: 2000000 }),
      'utf8'
    );
    const ss1 = await runHookScript('./hooks/session-start.mjs', { hookEventName: 'SessionStart', conversationId: 'test-conv' }, tmpDataDir);
    const ss2 = await runHookScript('./hooks/session-start.mjs', { hookEventName: 'SessionStart', conversationId: 'test-conv' }, tmpDataDir);
    assert.ok(ss1.json.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown, 'SessionStart 上限回退未触发提醒');
    assert.equal(ss1.json.injectSteps[0].systemMessage.systemMessage, '', 'SessionStart 提醒不应注入模型上下文');
    assert.deepEqual(ss2.json, {}, 'SessionStart 同一版本未去重');

    // 2. PostToolUse bloat tracer
    const pt = await runHookScript(
      './hooks/tool-audit.mjs',
      {
        hookEventName: 'PostToolUse',
        conversationId: 'test-trace-conv',
        stepIdx: 12,
        toolCall: { id: 't1', name: 'read_file', args: { Path: 'd:/demo/server.js' } }
      },
      tmpDataDir
    );
    assert.deepEqual(pt.json, {});
    const traceFile = path.join(tmpDataDir, 'tool-trace', 'test-trace-conv.jsonl');
    assert.ok(fs.existsSync(traceFile), 'PostToolUse 未写入 tool-trace');
    const traceRow = JSON.parse(fs.readFileSync(traceFile, 'utf8').trim());
    assert.equal(traceRow.toolName, 'read_file');
    assert.equal(traceRow.stepIdx, 12);

    // 3. PreToolUse budget gate: fast allow when mode='warn', ask when over budget in 'ask' mode
    fs.writeFileSync(
      path.join(tmpDataDir, 'settings.json'),
      JSON.stringify({ budgetGateMode: 'warn', dailyBudgetUsd: 0, sessionBudgetUsd: 0 }),
      'utf8'
    );
    const preAllow = await runHookScript(
      './hooks/pre-tool-budget.mjs',
      { hookEventName: 'PreToolUse', conversationId: 'test-conv', toolCall: { name: 'run_command' } },
      tmpDataDir
    );
    assert.equal(preAllow.json.decision, 'allow');

    // 4. PostInvocation watermark & budget watch
    const emptyRes = await runHookScript('./hooks/context-watch.mjs', { hookEventName: 'PostInvocation' }, tmpDataDir);
    assert.deepEqual(emptyRes.json, {});

    const { getOverviewData } = await import('../core/telemetry.mjs');
    const ov = getOverviewData({ range: 'all' });
    const sample =
      ov.activeSessions.find((s) => s.currentContextTokens > 0 && s.estimatedCostUsd >= 0.01) ||
      ov.activeSessions.find((s) => s.currentContextTokens > 0);
    if (sample) {
      const pct = (sample.currentContextTokens / (ov.contextConfig.effectiveLimit || 256000)) * 100;
      fs.writeFileSync(
        path.join(tmpDataDir, 'settings.json'),
        JSON.stringify({ watermarkAlertEnabled: true, watermarkThresholdPct: 50, sessionBudgetUsd: 0.01, budgetGateMode: 'ask' }),
        'utf8'
      );
      const preAsk = await runHookScript(
        './hooks/pre-tool-budget.mjs',
        { hookEventName: 'PreToolUse', conversationId: sample.conversation_id, toolCall: { name: 'run_command' } },
        tmpDataDir
      );
      if (sample.estimatedCostUsd >= 0.01) {
        assert.equal(preAsk.json.decision, 'ask', '超预算 ask 模式未触发弹窗确认');
      }

      const r1 = await runHookScript('./hooks/context-watch.mjs', { hookEventName: 'PostInvocation', conversationId: sample.conversation_id }, tmpDataDir);
      const r2 = await runHookScript('./hooks/context-watch.mjs', { hookEventName: 'PostInvocation', conversationId: sample.conversation_id }, tmpDataDir);
      if (pct >= 50 || sample.estimatedCostUsd >= 0.01) {
        assert.ok(r1.json.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown, '高水位/超预算会话未触发 user_markdown 提醒');
        assert.equal(r1.json.injectSteps[0].systemMessage.systemMessage, '', '提醒不应注入模型上下文');
        assert.deepEqual(r2.json, {}, '同一周期二次触发未去重');
      }
      console.log(`[PASS] 4/4 全套 4 个生命周期 Hook 校验通过 (preAllow=${preAllow.elapsedMs}ms, postInv=${r1.elapsedMs}ms)`);
    } else {
      console.log('[PASS] 4/4 全套 4 个生命周期 Hook 基础校验通过');
    }
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

async function main() {
  const pluginJson = await verifyManifestsAndCore();
  await verifySidecarServer();
  await verifyMcpServer(pluginJson.version);
  await verifyHook();
  console.log('\n全部原生插件校验项均已通过。');
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
