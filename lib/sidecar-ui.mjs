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
  :root{--bg:var(--background,#f8fafc);--fg:var(--foreground,#0f172a);--muted:var(--muted-foreground,#64748b);--card-bg:var(--card,#ffffff);--bd:var(--border,rgba(100,116,139,.22));--pri:var(--primary,#10b981);--ok:var(--success,#10b981);--warn:var(--warning,#f59e0b);--err:var(--error,#ef4444)}
  *{box-sizing:border-box}
  body{margin:0;padding:14px;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  .head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
  .title{font-size:15px;font-weight:700;display:flex;align-items:center;gap:8px}
  .ver{font-size:11px;font-weight:500;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--fg) 8%,transparent);color:var(--muted)}
  .card{background:var(--card-bg);border:1px solid var(--bd);border-radius:12px;padding:12px;margin-bottom:10px}
  .sec-title{font-size:11.5px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin:0 0 8px}
  .status-line{display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:6px}
  .dot{width:8px;height:8px;border-radius:999px;background:var(--muted)}
  .dot.ok{background:var(--ok)}
  .dot.warn{background:var(--warn)}
  .meta-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;font-size:11.5px;color:var(--muted)}
  .meta-item b{color:var(--fg);font-weight:600}
  .row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-top:1px solid color-mix(in srgb,var(--bd) 65%,transparent)}
  .row:first-of-type{border-top:0;padding-top:2px}
  .row-lbl{font-weight:500}
  .row-sub{font-size:11px;color:var(--muted)}
  input[type="checkbox"]{width:16px;height:16px;accent-color:var(--pri);cursor:pointer}
  select{background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:7px;padding:3px 8px;font-size:12px;cursor:pointer}
  .cmd{margin-top:8px;padding:8px;border-radius:8px;background:color-mix(in srgb,var(--fg) 6%,transparent);font:11px/1.4 ui-monospace,Consolas,monospace;word-break:break-all}
  .btn{border:1px solid var(--bd);background:transparent;color:var(--fg);border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer}
  .btn:hover{background:color-mix(in srgb,var(--fg) 6%,transparent)}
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
    <div id="missingHint" style="display:none;margin-top:8px;font-size:11.5px;color:var(--muted)"></div>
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
    <div class="row"><div><div class="row-lbl" data-i18n="showCost">估算对话费用</div><div class="row-sub" data-i18n="showCostSub">在回答底部与遥测面板显示本轮及累计估算费用</div></div><input type="checkbox" data-key="showCost"></div>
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
    showCost: '估算对话费用', showCostSub: '在回答底部与遥测面板显示本轮及累计估算费用',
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
    showCost: 'Estimated Cost', showCostSub: 'Show estimated per-turn and cumulative session cost',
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

async function refresh() {
  try {
    const data = await api('/api/status');
    const s = data.settings || {};
    const lang = s.language === 'en' ? 'en' : 'zh-CN';
    const dict = applyLang(lang);
    document.getElementById('langSel').value = lang;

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

void refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;
}

export function startSidecarWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '1.0.0',
  getStatus,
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
