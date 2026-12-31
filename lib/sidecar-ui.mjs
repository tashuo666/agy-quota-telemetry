import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

export function renderSidecarHtml({ version = '1.0.0' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agy Quota &amp; Telemetry</title>
<script src="/preload.js"></script>
<style>
  :root{--qt-bg:var(--background,#f8fafc);--qt-fg:var(--foreground,#0f172a);--qt-card:var(--card,var(--background,#ffffff));--qt-muted:color-mix(in srgb,var(--qt-fg) 72%,var(--qt-card));--qt-muted-strong:color-mix(in srgb,var(--qt-fg) 84%,var(--qt-card));--qt-bd:color-mix(in srgb,var(--qt-fg) 16%,transparent);--qt-pri:var(--primary,#10b981);--qt-ok:var(--success,#10b981);--qt-warn:var(--warning,#f59e0b);--qt-err:var(--error,#ef4444)}
  *{box-sizing:border-box}
  body{margin:0;padding:14px;background:var(--qt-bg);color:var(--qt-fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  .head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
  .title{font-size:15px;font-weight:700;display:flex;align-items:center;gap:8px}
  .ver{font-size:11px;font-weight:500;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--qt-fg) 8%,transparent);color:var(--qt-muted)}
  .card{background:var(--qt-card);border:1px solid var(--qt-bd);border-radius:12px;padding:12px;margin-bottom:10px}
  .sec-title{font-size:12px;font-weight:600;color:var(--qt-muted-strong);text-transform:uppercase;letter-spacing:.04em;margin:0 0 8px}
  .status-line{display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:6px}
  .dot{width:8px;height:8px;border-radius:999px;background:var(--qt-muted)}
  .dot.ok{background:var(--qt-ok)}
  .dot.warn{background:var(--qt-warn)}
  .meta-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;font-size:11.5px;color:var(--qt-muted)}
  .meta-item b{color:var(--qt-fg);font-weight:600}
  .row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-top:1px solid color-mix(in srgb,var(--qt-bd) 65%,transparent)}
  .row:first-of-type{border-top:0;padding-top:2px}
  .row-lbl{font-weight:500}
  .row-sub{font-size:11.5px;color:var(--qt-muted)}
  input[type="checkbox"]{width:16px;height:16px;accent-color:var(--qt-pri);cursor:pointer}
  select{background:var(--qt-bg);color:var(--qt-fg);border:1px solid var(--qt-bd);border-radius:7px;padding:3px 8px;font-size:12px;cursor:pointer}
  .cmd{margin-top:8px;padding:8px;border-radius:8px;background:color-mix(in srgb,var(--qt-fg) 6%,transparent);font:11px/1.4 ui-monospace,Consolas,monospace;word-break:break-all}
  .btn{border:1px solid var(--qt-bd);background:transparent;color:var(--qt-fg);border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer}
  .btn:hover{background:color-mix(in srgb,var(--qt-fg) 6%,transparent)}
  .btn-sm{padding:2px 8px;font-size:11.5px;line-height:1.4}
  .usage-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;flex-wrap:wrap}
  .usage-controls{display:inline-flex;align-items:center;gap:6px}
  .usage-period{font-size:11.5px;color:var(--qt-muted);margin-bottom:8px;font-variant-numeric:tabular-nums}
  .kpi-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-bottom:8px}
  .kpi{padding:7px 9px;border-radius:9px;background:color-mix(in srgb,var(--qt-fg) 4.5%,transparent);border:1px solid color-mix(in srgb,var(--qt-bd) 65%,transparent);min-width:0}
  .kpi-lbl{font-size:11px;font-weight:500;color:var(--qt-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .kpi-val{font-size:14px;font-weight:700;margin-top:1px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .kpi-sub{font-size:11px;color:var(--qt-muted);margin-top:1px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .usage-subhead{font-size:12px;font-weight:600;color:var(--qt-muted-strong);margin:8px 0 4px}
  .bar-row{display:flex;flex-direction:column;gap:3px;padding:4px 0;font-variant-numeric:tabular-nums}
  .bar-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px}
  .bar-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bar-meta{color:var(--qt-muted-strong);font-size:11.5px;font-weight:500;flex-shrink:0}
  .bar-track{width:100%;height:5px;border-radius:999px;background:color-mix(in srgb,var(--qt-fg) 12%,transparent);overflow:hidden}
  .bar-fill{height:100%;border-radius:999px;background:var(--qt-pri);transition:width .2s ease}
  .bar-fill.warn{background:var(--qt-warn)}
  .bar-fill.err{background:var(--qt-err)}
  .usage-empty{font-size:11.5px;color:var(--qt-muted);padding:4px 0}
</style>
</head>
<body>
  <div class="head">
    <div class="title">Quota &amp; Telemetry <span class="ver">v${version}</span></div>
    <select id="langSel" aria-label="Language">
      <option value="zh-CN">简体中文</option>
      <option value="en">English</option>
    </select>
  </div>

  <div class="card">
    <div class="status-line"><span id="dot" class="dot"></span><span id="statusText">Loading…</span></div>
    <div class="meta-grid" id="metaGrid"></div>
    <div id="missingHint" style="display:none;margin-top:8px;font-size:11.5px;color:var(--qt-muted)"></div>
  </div>

  <div class="card" id="usageCard">
    <div class="usage-head">
      <div class="sec-title" style="margin:0" data-i18n="secUsage">本周期用量 · Cycle Usage</div>
      <div class="usage-controls">
        <select id="usageRange" aria-label="Usage Range">
          <option value="weeklyQuota" data-i18n="optWeeklyCycle">本轮周限额</option>
          <option value="5hQuota" data-i18n="opt5hCycle">当前 5h 周期</option>
          <option value="today" data-i18n="optToday">今日</option>
          <option value="7d" data-i18n="opt7d">近 7 天</option>
        </select>
        <button id="usageRefreshBtn" type="button" class="btn btn-sm" data-i18n="btnRefresh">刷新</button>
      </div>
    </div>
    <div class="usage-period" id="usagePeriod">-</div>
    <div class="kpi-grid" id="usageKpis"></div>
    <div id="usagePoolsWrap" style="display:none">
      <div class="usage-subhead" data-i18n="usagePoolsTitle">各额度池消耗</div>
      <div id="usagePools"></div>
    </div>
    <div id="usageModelsWrap" style="display:none">
      <div class="usage-subhead" data-i18n="usageModelsTitle">按模型统计</div>
      <div id="usageModels"></div>
    </div>
  </div>

  <div class="card">
    <div class="sec-title" data-i18n="secQuota">额度显示 · Quota</div>
    <div class="row"><div><div class="row-lbl" data-i18n="enabled">总开关</div><div class="row-sub" data-i18n="enabledSub">启用或暂停全部界面增强</div></div><input type="checkbox" data-key="enabled"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="composerQuota">输入框额度</div><div class="row-sub" data-i18n="composerQuotaSub">输入框底部显示 5h / 周剩余额度与进度弹窗</div></div><input type="checkbox" data-key="composerQuota"></div>
    <div class="row"><div class="row-lbl" data-i18n="composerQuotaWindow">输入框额度窗口</div><select data-key="composerQuotaWindow"><option value="both" data-i18n="optBoth">5h + 周 (双环)</option><option value="auto" data-i18n="optAuto">自动 (最紧)</option><option value="5h" data-i18n="opt5h">仅 5h</option><option value="weekly" data-i18n="optWeekly">仅周额度</option></select></div>
    <div class="row"><div><div class="row-lbl" data-i18n="composerQuotaHalo">输入框额度光环</div><div class="row-sub" data-i18n="composerQuotaHaloSub">围绕输入框边框的柔和剩余额度进度光环</div></div><input type="checkbox" data-key="composerQuotaHalo"></div>
    <div class="row"><div class="row-lbl" data-i18n="composerQuotaHaloWindow">光环额度窗口</div><select data-key="composerQuotaHaloWindow"><option value="auto" data-i18n="optAuto">自动 (最紧)</option><option value="5h" data-i18n="opt5h">仅 5h</option><option value="weekly" data-i18n="optWeekly">仅周额度</option></select></div>
    <div class="row"><div class="row-lbl" data-i18n="composerQuotaHaloTone">光环配色</div><select data-key="composerQuotaHaloTone"><option value="semantic" data-i18n="optSemantic">语义色</option><option value="monochrome" data-i18n="optMonochrome">单色极简</option></select></div>
    <div class="row"><div><div class="row-lbl" data-i18n="overviewQuota">概览面板额度</div><div class="row-sub" data-i18n="overviewQuotaSub">在右侧概览面板展示各模型组 5h / 周额度</div></div><input type="checkbox" data-key="overviewQuota"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="hideClaudeQuota">隐藏 Claude/GPT 额度</div><div class="row-sub" data-i18n="hideClaudeQuotaSub">在额度列表与概览中隐藏非当前 Claude/GPT 分组</div></div><input type="checkbox" data-key="hideClaudeQuota"></div>
  </div>

  <div class="card">
    <div class="sec-title" data-i18n="secTelemetry">遥测与耗时 · Telemetry</div>
    <div class="row"><div><div class="row-lbl" data-i18n="contextRing">上下文窗口环</div><div class="row-sub" data-i18n="contextRingSub">占用百分比、分类占比与缓存复用分析</div></div><input type="checkbox" data-key="contextRing"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="speedStats">速度与遥测曲线</div><div class="row-sub" data-i18n="speedStatsSub">实时 tok/s、吞吐/缓存曲线与 TTFT</div></div><input type="checkbox" data-key="speedStats"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="timing">轮次耗时</div><div class="row-sub" data-i18n="timingSub">精确用时与完成时间提示</div></div><input type="checkbox" data-key="timing"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="turnMeta">轮次 Token 摘要</div><div class="row-sub" data-i18n="turnMetaSub">回答底部显示模型、缓存命中、总消耗 Token 与速度</div></div><input type="checkbox" data-key="turnMeta"></div>
    <div class="row"><div><div class="row-lbl" data-i18n="showCost">估算对话费用</div><div class="row-sub" data-i18n="showCostSub">在回答底部、上下文与遥测面板显示本轮及累计估算费用（含子代理）</div></div><input type="checkbox" data-key="showCost"></div>
    <div class="row"><div class="row-lbl" data-i18n="currency">费用币种</div><select data-key="currency"><option value="USD" data-i18n="optUSD">USD ($)</option><option value="CNY" data-i18n="optCNY">CNY (¥)</option><option value="HKD" data-i18n="optHKD">HKD (HK$)</option><option value="TWD" data-i18n="optTWD">TWD (NT$)</option><option value="EUR" data-i18n="optEUR">EUR (€)</option><option value="GBP" data-i18n="optGBP">GBP (£)</option><option value="JPY" data-i18n="optJPY">JPY (¥)</option></select></div>
    <div class="row"><div><div class="row-lbl" data-i18n="toolDetails">工具调用详情</div><div class="row-sub" data-i18n="toolDetailsSub">按需懒加载分组工具参数与输出预览</div></div><input type="checkbox" data-key="toolDetails"></div>
    <div class="row"><div class="row-lbl" data-i18n="composerIndicatorTone">指示器配色</div><select data-key="composerIndicatorTone"><option value="semantic" data-i18n="optSemantic">语义色</option><option value="muted" data-i18n="optMuted">柔和中性</option></select></div>
    <div class="row"><div class="row-lbl" data-i18n="tokenUnit">Token 单位</div><select data-key="tokenUnit"><option value="compact" data-i18n="optCompact">简写 (12.3k)</option><option value="exact" data-i18n="optExact">精确数字</option></select></div>
    <div class="row"><div class="row-lbl" data-i18n="compact">紧凑图标模式</div><input type="checkbox" data-key="composerIndicatorCompact"></div>
  </div>

<script>
const params = new URLSearchParams(location.search);
const token = params.get('token') || '';
const api = (path, opts = {}) => {
  if (window.sidecar?.secureFetch) return window.sidecar.secureFetch(path, opts).then(r => r.json());
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers['X-Sidecar-Token'] = token;
  return fetch(path, { ...opts, headers }).then(r => r.json());
};

const I18N = {
  'zh-CN': {
    secUsage: '本周期用量 · Cycle Usage',
    optWeeklyCycle: '本轮周限额', opt5hCycle: '当前 5h 周期', optToday: '今日', opt7d: '近 7 天',
    btnRefresh: '刷新',
    usagePoolsTitle: '各额度池消耗',
    usageModelsTitle: '按模型统计',
    secQuota: '额度显示 · Quota',
    secTelemetry: '遥测与耗时 · Telemetry',
    enabled: '总开关', enabledSub: '启用或暂停全部界面增强',
    composerQuota: '输入框额度', composerQuotaSub: '输入框底部显示 5h / 周剩余额度与进度弹窗',
    composerQuotaWindow: '输入框额度窗口',
    composerQuotaHalo: '输入框额度光环', composerQuotaHaloSub: '围绕输入框边框的柔和剩余额度进度光环',
    composerQuotaHaloWindow: '光环额度窗口',
    composerQuotaHaloTone: '光环配色',
    overviewQuota: '概览面板额度', overviewQuotaSub: '在右侧概览面板展示各模型组 5h / 周额度',
    hideClaudeQuota: '隐藏 Claude/GPT 额度', hideClaudeQuotaSub: '在额度列表与概览中隐藏非当前 Claude/GPT 分组',
    contextRing: '上下文窗口环', contextRingSub: '占用百分比、分类占比与缓存复用分析',
    speedStats: '速度与遥测曲线', speedStatsSub: '实时 tok/s、吞吐/缓存曲线与 TTFT',
    timing: '轮次耗时', timingSub: '精确用时与完成时间提示',
    turnMeta: '轮次 Token 摘要', turnMetaSub: '回答底部显示模型、缓存命中、总消耗 Token 与速度',
    showCost: '估算对话费用', showCostSub: '在回答底部、上下文与遥测面板显示本轮及累计估算费用（含子代理）',
    currency: '费用币种',
    optUSD: 'USD ($)', optCNY: 'CNY (¥)', optHKD: 'HKD (HK$)', optTWD: 'TWD (NT$)', optEUR: 'EUR (€)', optGBP: 'GBP (£)', optJPY: 'JPY (¥)',
    toolDetails: '工具调用详情', toolDetailsSub: '按需懒加载分组工具参数与输出预览',
    composerIndicatorTone: '指示器配色',
    tokenUnit: 'Token 单位',
    compact: '紧凑图标模式',
    optBoth: '5h + 周 (双环)', optAuto: '自动 (最紧)', opt5h: '仅 5h', optWeekly: '仅周额度',
    optSemantic: '语义色', optMonochrome: '单色极简', optMuted: '柔和中性',
    optCompact: '简写 (12.3k)', optExact: '精确数字',
    ok: '运行正常（事件驱动 CDP）',
    wait: '等待 Antigravity 调试端口',
    mode: '连接模式', targets: '已接入窗口', latency: '最近注入耗时', bundle: '注入体积'
  },
  en: {
    secUsage: 'Cycle Usage',
    optWeeklyCycle: 'Weekly Quota Cycle', opt5hCycle: 'Current 5h Cycle', optToday: 'Today', opt7d: 'Last 7 Days',
    btnRefresh: 'Refresh',
    usagePoolsTitle: 'Quota Pool Consumption',
    usageModelsTitle: 'Usage by Model',
    secQuota: 'Quota',
    secTelemetry: 'Telemetry & Timing',
    enabled: 'Master Switch', enabledSub: 'Enable or pause all UI enhancements',
    composerQuota: 'Composer Quota', composerQuotaSub: '5h / weekly quota ring and progress popover in composer',
    composerQuotaWindow: 'Composer Quota Window',
    composerQuotaHalo: 'Composer Quota Halo', composerQuotaHaloSub: 'Subtle progress halo around the composer frame',
    composerQuotaHaloWindow: 'Halo Quota Window',
    composerQuotaHaloTone: 'Halo Tone',
    overviewQuota: 'Overview Quota', overviewQuotaSub: 'Show model group 5h / weekly quota in Overview panel',
    hideClaudeQuota: 'Hide Claude/GPT Quota', hideClaudeQuotaSub: 'Hide non-active Claude/GPT group in popover and overview',
    contextRing: 'Context Ring', contextRingSub: 'Context usage ring, category breakdown & cache ratio',
    speedStats: 'Speed & Sparkline', speedStatsSub: 'Live tok/s, throughput/cache sparkline & TTFT',
    timing: 'Turn Timing', timingSub: 'Accurate worked-for duration & completion timestamp',
    turnMeta: 'Turn Meta Strip', turnMetaSub: 'Inline model, cache hit %, total tokens, and speed per response',
    showCost: 'Estimated Cost', showCostSub: 'Show estimated per-turn & cumulative session cost (incl. subagents)',
    currency: 'Currency',
    optUSD: 'USD ($)', optCNY: 'CNY (¥)', optHKD: 'HKD (HK$)', optTWD: 'TWD (NT$)', optEUR: 'EUR (€)', optGBP: 'GBP (£)', optJPY: 'JPY (¥)',
    toolDetails: 'Lazy Tool Details', toolDetailsSub: 'On-demand grouped tool call arguments & previews',
    composerIndicatorTone: 'Indicator Tone',
    tokenUnit: 'Token Unit',
    compact: 'Compact Icon Mode',
    optBoth: '5h + Weekly (Dual)', optAuto: 'Auto (Tightest)', opt5h: '5h Only', optWeekly: 'Weekly Only',
    optSemantic: 'Semantic', optMonochrome: 'Monochrome', optMuted: 'Muted',
    optCompact: 'Compact (12.3k)', optExact: 'Exact',
    ok: 'Active (Event-driven CDP)',
    wait: 'Waiting for Antigravity debug port',
    mode: 'CDP Mode', targets: 'Attached Windows', latency: 'Last Attach', bundle: 'Bundle Size'
  }
};

function applyLang(lang) {
  const dict = I18N[lang] || I18N['zh-CN'];
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const k = el.getAttribute('data-i18n');
    if (dict[k]) el.textContent = dict[k];
  }
  return dict;
}

function renderMetaGrid(items) {
  const grid = document.getElementById('metaGrid');
  grid.textContent = '';
  for (const [label, value] of items) {
    const cell = document.createElement('div');
    cell.className = 'meta-item';
    cell.append(document.createTextNode(label + ': '));
    const b = document.createElement('b');
    b.textContent = String(value);
    cell.append(b);
    grid.append(cell);
  }
}

const CURRENCY_META = {
  USD: { symbol: '$', decimals: 2, rate: 1 },
  CNY: { symbol: '¥', decimals: 2, rate: 6.7 },
  HKD: { symbol: 'HK$', decimals: 2, rate: 7.8 },
  TWD: { symbol: 'NT$', decimals: 2, rate: 32.5 },
  EUR: { symbol: '€', decimals: 2, rate: 0.92 },
  GBP: { symbol: '£', decimals: 2, rate: 0.79 },
  JPY: { symbol: '¥', decimals: 0, rate: 150 }
};

let currentSettings = { language: 'zh-CN', currency: 'USD', tokenUnit: 'compact' };
let lastUsage = null;
let usageLoading = false;

function fmtTokens(n) {
  if (n == null || !Number.isFinite(Number(n))) return '-';
  const v = Math.round(Number(n));
  if (currentSettings.tokenUnit === 'exact') return v.toLocaleString();
  if (v >= 1000000) return (v / 1000000).toFixed(v >= 10000000 ? 1 : 2) + 'M';
  if (v >= 1000) return (v / 1000).toFixed(v >= 100000 ? 0 : 1) + 'k';
  return String(v);
}

function fmtCost(usd) {
  if (usd == null || !Number.isFinite(Number(usd))) return '-';
  const meta = Object.prototype.hasOwnProperty.call(CURRENCY_META, currentSettings.currency)
    ? CURRENCY_META[currentSettings.currency]
    : CURRENCY_META.USD;
  const amt = Number(usd) * meta.rate;
  const abs = Math.abs(amt);
  const sign = amt < 0 ? '-' : '';
  if (meta.decimals === 0) {
    if (abs === 0) return meta.symbol + '0';
    if (abs >= 1) return sign + meta.symbol + Math.round(abs).toLocaleString('en-US');
    if (abs >= 0.01) return sign + meta.symbol + abs.toFixed(2).replace(/\\.0+$|(\\.\\d*[1-9])0+$/, '$1');
    return sign + '< ' + meta.symbol + '0.01';
  }
  return sign + meta.symbol + abs.toFixed(abs !== 0 && abs < 0.01 ? 4 : 2);
}

function fmtShortTime(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  const p = v => String(v).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtCountdown(resetMs, lang) {
  if (!Number.isFinite(resetMs)) return '';
  const diff = resetMs - Date.now();
  if (diff <= 0) return '';
  const totalMin = Math.max(1, Math.ceil(diff / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (lang !== 'en') {
    if (days > 0) return hours > 0 ? days + '天' + hours + '小时后' : days + '天后';
    if (hours > 0) return mins > 0 ? hours + '小时' + mins + '分后' : hours + '小时后';
    return mins + '分后';
  }
  if (days > 0) return hours > 0 ? days + 'd ' + hours + 'h' : days + 'd';
  if (hours > 0) return mins > 0 ? hours + 'h ' + mins + 'm' : hours + 'h';
  return mins + 'm';
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function renderUsage(u) {
  const lang = currentSettings.language === 'en' ? 'en' : 'zh-CN';
  const zh = lang !== 'en';
  const periodEl = document.getElementById('usagePeriod');
  const kpisEl = document.getElementById('usageKpis');
  const poolsWrap = document.getElementById('usagePoolsWrap');
  const poolsEl = document.getElementById('usagePools');
  const modelsWrap = document.getElementById('usageModelsWrap');
  const modelsEl = document.getElementById('usageModels');

  kpisEl.textContent = '';
  poolsEl.textContent = '';
  modelsEl.textContent = '';

  if (!u) {
    periodEl.textContent = usageLoading ? (zh ? '正在统计本周期用量…' : 'Calculating cycle usage…') : (zh ? '暂无统计数据' : 'No usage data');
    poolsWrap.style.display = 'none';
    modelsWrap.style.display = 'none';
    return;
  }

  const nowLabel = zh ? '现在' : 'now';
  const parts = [fmtShortTime(u.startMs) + ' ~ ' + nowLabel];
  if (u.status === 'active' && u.resetTimeMs) {
    const cd = fmtCountdown(u.resetTimeMs, lang);
    if (cd) parts.push((zh ? '重置: ' : 'Resets: ') + cd);
  } else if (u.status === 'fallback') {
    parts.push(zh ? '滚动窗口（尚未同步账号额度）' : 'Rolling window (quota not synced yet)');
  } else if (u.status === 'unstarted') {
    parts.push(zh ? '新周期尚未开始消耗' : 'New cycle not started');
  }
  if (u.scanMs != null) parts.push(u.scanMs + 'ms');
  periodEl.textContent = parts.join(' · ');

  const primaryPool = (Array.isArray(u.pools) ? u.pools : []).find(p => p.key === 'gemini' && p.usedPercent != null)
    || (Array.isArray(u.pools) ? u.pools : []).find(p => p.usedPercent != null)
    || null;

  const hasSubCost = u.subagentCostUsd != null && u.subagentCostUsd > 0;
  const hasSubTok = (u.subagentTotalTokens || 0) > 0;
  const hasSubConvs = (u.subagentConversationCount || 0) > 0;

  const costSubs = [];
  if (hasSubCost) {
    costSubs.push((zh ? '主 ' : 'Main ') + (u.rootCostUsd != null ? fmtCost(u.rootCostUsd) : '-') + (zh ? ' · 子 ' : ' · Sub ') + fmtCost(u.subagentCostUsd));
  }
  if (u.cacheSavingsUsd > 0) {
    costSubs.push((zh ? '缓存节省 ' : 'Saved ') + fmtCost(u.cacheSavingsUsd));
  } else if (!costSubs.length) {
    costSubs.push(zh ? '按标准 API 单价' : 'Standard API rates');
  }

  const tokenSubs = [];
  if (hasSubTok) {
    tokenSubs.push((zh ? '主 ' : 'Main ') + fmtTokens(u.rootTotalTokens || 0) + (zh ? ' · 子 ' : ' · Sub ') + fmtTokens(u.subagentTotalTokens));
  }
  tokenSubs.push(u.cacheHitPercent != null ? (zh ? '缓存命中 ' : 'Cache ') + u.cacheHitPercent + '%' : (zh ? '缓存 -' : 'Cache -'));

  const convSubs = [];
  if (hasSubConvs) {
    convSubs.push((zh ? '主 ' : 'Main ') + (u.rootConversationCount || 0) + (zh ? ' + 子 ' : ' + Sub ') + u.subagentConversationCount);
  }
  convSubs.push((zh ? '输出 ' : 'Out ') + fmtTokens(u.outputTokens));

  const kpis = [
    [zh ? '估算花费' : 'Est. Cost', fmtCost(u.costUsd), costSubs],
    [zh ? '总消耗 Token' : 'Total Tokens', fmtTokens(u.totalTokens), tokenSubs],
    [zh ? '对话 / 请求' : 'Chats / Reqs', (u.conversationCount || 0) + ' / ' + (u.requestCount || 0), convSubs],
    [
      zh ? '周期额度已用' : 'Quota Used',
      primaryPool ? primaryPool.usedPercent + '%' : '-',
      [primaryPool ? (primaryPool.label + ' · ' + (zh ? '剩余 ' : 'Left ') + primaryPool.remainingPercent + '%') : (zh ? '日历窗口' : 'Calendar range')]
    ]
  ];

  for (const [lbl, val, subs] of kpis) {
    const box = makeEl('div', 'kpi');
    box.title = [lbl + ': ' + val].concat(subs).join('\\n');
    box.append(makeEl('div', 'kpi-lbl', lbl), makeEl('div', 'kpi-val', val));
    for (const s of subs) box.append(makeEl('div', 'kpi-sub', s));
    kpisEl.append(box);
  }

  const pools = Array.isArray(u.pools) ? u.pools : [];
  if (pools.length) {
    poolsWrap.style.display = 'block';
    for (const p of pools) {
      const row = makeEl('div', 'bar-row');
      const top = makeEl('div', 'bar-top');
      top.append(makeEl('span', 'bar-name', p.label));
      const pctText = p.usedPercent != null
        ? (zh ? '已用 ' + p.usedPercent + '% · ' : p.usedPercent + '% used · ')
        : '';
      top.append(makeEl('span', 'bar-meta', pctText + fmtTokens(p.totalTokens) + (p.costUsd != null ? ' · ' + fmtCost(p.costUsd) : '')));
      const track = makeEl('div', 'bar-track');
      const fill = makeEl('div', 'bar-fill' + (p.usedPercent >= 90 ? ' err' : p.usedPercent >= 75 ? ' warn' : ''));
      fill.style.width = (p.usedPercent != null ? Math.min(100, Math.max(0, p.usedPercent)) : 0) + '%';
      track.append(fill);
      row.append(top, track);
      poolsEl.append(row);
    }
  } else {
    poolsWrap.style.display = 'none';
  }

  const models = Array.isArray(u.models) ? u.models.slice(0, 6) : [];
  if (models.length) {
    modelsWrap.style.display = 'block';
    const maxTok = Math.max(1, ...models.map(m => m.totalTokens || 0));
    for (const m of models) {
      const row = makeEl('div', 'bar-row');
      const top = makeEl('div', 'bar-top');
      top.append(makeEl('span', 'bar-name', m.shortName || m.modelName));
      top.append(makeEl('span', 'bar-meta', fmtTokens(m.totalTokens) + (m.costUsd != null ? ' · ' + fmtCost(m.costUsd) : '')));
      const track = makeEl('div', 'bar-track');
      const fill = makeEl('div', 'bar-fill');
      fill.style.width = Math.min(100, Math.max(2, Math.round((m.totalTokens || 0) / maxTok * 100))) + '%';
      track.append(fill);
      row.append(top, track);
      modelsEl.append(row);
    }
  } else {
    modelsWrap.style.display = 'block';
    modelsEl.append(makeEl('div', 'usage-empty', zh ? '本周期暂无模型调用记录' : 'No model requests in this window'));
  }
}

async function refreshUsage(force = false) {
  if (usageLoading) return;
  usageLoading = true;
  const btn = document.getElementById('usageRefreshBtn');
  if (btn) btn.disabled = true;
  try {
    const range = document.getElementById('usageRange')?.value || 'weeklyQuota';
    const res = await api('/api/usage?range=' + encodeURIComponent(range) + (force ? '&force=1' : ''));
    if (res?.ok && res.usage) {
      lastUsage = res.usage;
      renderUsage(lastUsage);
    }
  } catch {}
  finally {
    usageLoading = false;
    if (btn) btn.disabled = false;
  }
}

async function refresh() {
  try {
    const data = await api('/api/status');
    const s = data.settings || {};
    const lang = s.language === 'en' ? 'en' : 'zh-CN';
    currentSettings = {
      language: lang,
      currency: s.currency || 'USD',
      tokenUnit: s.tokenUnit || 'compact'
    };
    const dict = applyLang(lang);
    document.getElementById('langSel').value = lang;
    if (lastUsage) renderUsage(lastUsage);

    for (const el of document.querySelectorAll('[data-key]')) {
      const k = el.getAttribute('data-key');
      if (el.type === 'checkbox') el.checked = Boolean(s[k]);
      else if (s[k] != null) el.value = String(s[k]);
    }

    const dot = document.getElementById('dot');
    const statusText = document.getElementById('statusText');
    dot.className = 'dot ' + (data.connected ? 'ok' : 'warn');
    statusText.textContent = data.connected ? dict.ok : dict.wait;

    const kb = data.bundleBytes ? (data.bundleBytes / 1024).toFixed(1) + ' KB' : '-';
    renderMetaGrid([
      [dict.mode, data.mode || '-'],
      [dict.targets, data.attachedTargets ?? 0],
      [dict.latency, data.lastAttachMs != null ? data.lastAttachMs + 'ms' : '-'],
      [dict.bundle, kb]
    ]);

    const hint = document.getElementById('missingHint');
    hint.textContent = '';
    if (!data.connected && data.manualCommand) {
      hint.style.display = 'block';
      hint.append(document.createTextNode(lang === 'en'
        ? 'Launch Antigravity with remote debugging enabled:'
        : '请使用调试端口参数启动 Antigravity：'));
      const cmd = document.createElement('div');
      cmd.className = 'cmd';
      cmd.textContent = data.manualCommand;
      hint.append(cmd);
    } else {
      hint.style.display = 'none';
    }
  } catch {}
}

document.getElementById('langSel').addEventListener('change', async e => {
  await api('/api/settings', { method: 'POST', body: JSON.stringify({ language: e.target.value }) });
  await refresh();
});

for (const el of document.querySelectorAll('[data-key]')) {
  el.addEventListener('change', async () => {
    const key = el.getAttribute('data-key');
    const value = el.type === 'checkbox' ? el.checked : el.value;
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ [key]: value }) });
    await refresh();
  });
}

document.getElementById('usageRange').addEventListener('change', () => {
  void refreshUsage(false);
});

document.getElementById('usageRefreshBtn').addEventListener('click', () => {
  void refreshUsage(true);
});

void refresh();
void refreshUsage(false);
setInterval(refresh, 5000);
setInterval(() => {
  if (!document.hidden) void refreshUsage(false);
}, 60000);
</script>
</body>
</html>`;
}

export function startSidecarWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '1.0.0',
  getStatus,
  getUsage,
  onSetSettings,
  env = process.env
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(Object.assign(async () => {}, { origin: '' }));
  }
  const preloadJs = findPreloadJs(env);
  const cleanToken = typeof token === 'string' ? token.trim() : '';

  const isAuthorized = (req, url) => {
    if (url.pathname === '/preload.js' || url.pathname === '/') return true;
    if (!cleanToken) return true;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (!isAuthorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderSidecarHtml({ version }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const status = (await getStatus?.()) || {};
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ version, ...status }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      try {
        const preset = url.searchParams.get('range') || 'weeklyQuota';
        const force = url.searchParams.get('force') === '1';
        const usage = await getUsage?.({ preset, force });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, usage: usage || null }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Usage query failed' }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        const saved = await onSetSettings?.(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, settings: saved }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const close = () => new Promise(done => server.close(() => done()));
      close.origin = `http://127.0.0.1:${server.address().port}`;
      resolve(close);
    });
  });
}
