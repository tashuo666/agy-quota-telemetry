(function initAgyQuotaTelemetry() {
  function boot() {
    if (!document.head || !document.body || !globalThis.React || !globalThis.ReactDOM?.createRoot) {
      setTimeout(boot, 50);
      return;
    }
    delete globalThis.__agyQtBootPending;

    const meta = globalThis.__agyQtMeta || {};
    const version = meta.version || '1.0.0';
    const bundleHash = meta.bundleHash || '';
    const QH = globalThis.__agyQtQuotaHelpers;
    const R = globalThis.React;
    const h = R.createElement;
    const createRoot = globalThis.ReactDOM.createRoot;
    const createPortal = globalThis.ReactDOM.createPortal;

    globalThis.__agyQuotaTelemetry?.dispose?.();

    let disposed = false;
    let options = { ...(meta.defaultSettings || {}), ...(meta.initialSettings || {}) };
    let revision = 0;
    const listeners = new Set();
    const emit = () => {
      revision++;
      for (const fn of listeners) {
        try { fn(); } catch {}
      }
    };
    const useRevision = () => {
      const [, setTick] = R.useState(0);
      R.useEffect(() => {
        const cb = () => setTick(n => n + 1);
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }, []);
      return revision;
    };

    const isZh = () => String(options.language || 'zh-CN').startsWith('zh');
    const ui = (zh, en) => (isZh() ? zh : en);

    // ---- Host RPC bridge ----
    const pendingRpc = new Map();
    let rpcSeq = 0;
    globalThis.__agyQtReceive = (id, payload) => {
      const entry = pendingRpc.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingRpc.delete(id);
      if (payload && payload.error && payload.ok === false) entry.reject(new Error(payload.error));
      else entry.resolve(payload);
    };

    function callHost(method, params = {}, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        if (typeof globalThis.__agyQtHost !== 'function') {
          reject(new Error('Host bridge unavailable'));
          return;
        }
        const id = ++rpcSeq;
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`${method} timeout`));
        }, timeoutMs);
        pendingRpc.set(id, { resolve, reject, timer });
        try {
          globalThis.__agyQtHost(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err);
        }
      });
    }

    // ---- Formatting helpers ----
    function fmtTokens(n) {
      if (n == null || !Number.isFinite(Number(n))) return '-';
      const v = Math.round(Number(n));
      if (options.tokenUnit === 'exact') return v.toLocaleString();
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`;
      if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}k`;
      return String(v);
    }

    function fmtDuration(ms) {
      if (ms == null || !Number.isFinite(Number(ms)) || ms < 0) return '-';
      const totalSec = Math.round(ms / 1000);
      if (totalSec < 1) return `${Math.round(ms)}ms`;
      if (totalSec < 60) return isZh() ? `${totalSec}秒` : `${totalSec}s`;
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      if (mins < 60) return isZh() ? (secs ? `${mins}分${secs}秒` : `${mins}分`) : (secs ? `${mins}m ${secs}s` : `${mins}m`);
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return isZh() ? (remMins ? `${hrs}小时${remMins}分` : `${hrs}小时`) : (remMins ? `${hrs}h ${remMins}m` : `${hrs}h`);
    }

    function fmtLatency(ms) {
      if (ms == null || !Number.isFinite(Number(ms))) return '-';
      if (ms < 1000) return `${Math.round(ms)}ms`;
      return `${(ms / 1000).toFixed(2)}s`;
    }

    function fmtCompleted(isoStr) {
      if (!isoStr) return '';
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return '';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${ui('完成于', 'Completed at')} ${hh}:${mm}:${ss}`;
    }

    function fmtTps(tps) {
      if (tps == null || !Number.isFinite(Number(tps))) return '';
      const n = Number(tps);
      return `${n >= 100 ? Math.round(n) : n.toFixed(1)} tok/s`;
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

    function fmtCost(usdValue) {
      if (usdValue == null || !Number.isFinite(Number(usdValue))) return '-';
      const code = Object.hasOwn(CURRENCY_META, options.currency) ? options.currency : 'USD';
      const metaCur = CURRENCY_META[code];
      const amt = Number(usdValue) * metaCur.rate;
      const abs = Math.abs(amt);
      const sign = amt < 0 ? '-' : '';
      const sym = metaCur.symbol;
      if (metaCur.decimals === 0) {
        if (abs === 0) return `${sym}0`;
        if (abs >= 1) return `${sign}${sym}${Math.round(abs).toLocaleString('en-US')}`;
        if (abs >= 0.01) return `${sign}${sym}${abs.toFixed(2).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1')}`;
        return `${sign}< ${sym}0.01`;
      }
      return `${sign}${sym}${abs.toFixed(abs !== 0 && abs < 0.01 ? 4 : 2)}`;
    }

    // ---- Styles ----
    const STYLE_ID = 'agy-qt-style';
    const css = `
      .agy-qt-trigger{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 6px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground,#71717a);font-size:12px;line-height:1;cursor:pointer;transition:background-color .14s ease,color .14s ease;white-space:nowrap;user-select:none}
      .agy-qt-trigger:hover{background:color-mix(in srgb,var(--foreground,#888) 7%,transparent);color:var(--foreground,#18181b)}
      .agy-qt-trigger[data-compact="true"]{width:26px;padding:0}
      .agy-qt-trigger .agy-qt-lbl{font-variant-numeric:tabular-nums;font-weight:500}
      .agy-qt-popover{position:fixed;z-index:99990;background:var(--popover,var(--card,var(--background,#fff)));color:var(--popover-foreground,var(--foreground,#18181b));border:1px solid var(--border,rgba(128,128,128,.22));border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.08);overflow-y:auto;max-height:78vh;font-size:12px;line-height:1.4;backdrop-filter:blur(10px)}
      .agy-qt-tip{position:fixed;z-index:99999;pointer-events:none;max-width:300px;padding:5px 8px;border-radius:7px;background:var(--popover,var(--foreground,#18181b));color:var(--popover-foreground,var(--background,#fff));border:1px solid var(--border,rgba(128,128,128,.25));box-shadow:0 6px 18px rgba(0,0,0,.22);font-size:11px;line-height:1.4;white-space:pre-line;word-break:break-word;opacity:0;transition:opacity .12s ease}
      .agy-qt-tip[data-visible="true"]{opacity:1}
      .agy-qt-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:3px 8px;font-variant-numeric:tabular-nums}
      .agy-qt-sep{height:1px;margin:4px 0;background:color-mix(in srgb,var(--border,#888) 70%,transparent)}
      .agy-qt-muted{color:var(--muted-foreground,#71717a)}
      .agy-qt-ctx-row{display:flex;align-items:center;gap:8px;padding:2.5px 4px;border-radius:5px;width:100%;border:0;background:transparent;color:inherit;font-size:12px;text-align:left;font-variant-numeric:tabular-nums;transition:opacity .12s,background-color .12s}
      .agy-qt-ctx-row[data-expandable="true"]{cursor:pointer}
      .agy-qt-ctx-row[data-expandable="true"]:hover{background:color-mix(in srgb,var(--foreground,#888) 6%,transparent)}
      .agy-qt-ctx-row[data-dimmed="true"]{opacity:.42}
      .agy-qt-ctx-seg{height:100%;transition:opacity .12s}
      .agy-qt-ctx-seg[data-dimmed="true"]{opacity:.32}
      .agy-qt-ctx-child{display:flex;align-items:center;gap:8px;padding:1.5px 4px 1.5px 22px;font-size:11px;color:var(--muted-foreground,#71717a);font-variant-numeric:tabular-nums}
      .agy-qt-halo-root{position:absolute;inset:0;pointer-events:none;z-index:2;border-radius:inherit}
      .agy-qt-halo-svg{position:absolute;inset:-5px;width:calc(100% + 10px);height:calc(100% + 10px);pointer-events:none;overflow:visible}
      .agy-qt-halo-track{stroke:color-mix(in srgb,var(--foreground,#888) 12%,transparent)}
      .agy-qt-halo-glow{opacity:.24;filter:blur(2.6px);transition:stroke-dasharray 420ms cubic-bezier(.22,1,.36,1),stroke-dashoffset 420ms cubic-bezier(.22,1,.36,1)}
      .dark .agy-qt-halo-glow{opacity:.4}
      .agy-qt-halo-stroke{opacity:.86;transition:stroke-dasharray 420ms cubic-bezier(.22,1,.36,1),stroke-dashoffset 420ms cubic-bezier(.22,1,.36,1)}
      .dark .agy-qt-halo-stroke{opacity:.94}
      .agy-qt-ov-card{margin:6px 8px;border:1px solid color-mix(in srgb,var(--border,#888) 70%,transparent);border-radius:10px;background:color-mix(in srgb,var(--card,var(--background,transparent)) 70%,transparent);overflow:hidden}
      .agy-qt-ov-head{display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%;padding:6px 10px;border:0;background:transparent;color:var(--foreground,inherit);font-size:12px;font-weight:600;cursor:pointer;text-align:left}
      .agy-qt-ov-head:hover{background:color-mix(in srgb,var(--foreground,#888) 5%,transparent)}
      .agy-qt-ov-body{display:flex;flex-direction:column;gap:4px;padding:2px 8px 8px}
      .agy-qt-ov-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 2px;font-size:11.5px}
      .agy-qt-ov-pills{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
      .agy-qt-qpill{position:relative;display:inline-flex;align-items:center;gap:4px;padding:2px 6px 4px;border-radius:6px;background:color-mix(in srgb,var(--secondary,#888) 65%,transparent);font-size:11px;font-variant-numeric:tabular-nums;overflow:hidden}
      .agy-qt-qpill-bar{position:absolute;left:0;bottom:0;height:2px;border-radius:2px;background:var(--primary,#3b82f6)}
      .agy-qt-qpill[data-tone="warning"] .agy-qt-qpill-bar{background:var(--warning,#f59e0b)}
      .agy-qt-qpill[data-tone="critical"] .agy-qt-qpill-bar{background:var(--error,#ef4444)}
      .agy-qt-qpill[data-tone="critical"]{color:var(--error,#ef4444)}
      .agy-qt-qpill[data-tone="warning"]{color:var(--warning,#d97706)}
      .agy-qt-turn-meta{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;margin-left:8px;font-size:11.5px;color:var(--muted-foreground,#71717a);font-variant-numeric:tabular-nums}
      .agy-qt-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--secondary,#888) 75%,transparent);color:var(--secondary-foreground,var(--foreground,inherit));font-size:11px;font-weight:500;line-height:1.25}
      .agy-qt-tool-btn{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border:1px solid color-mix(in srgb,var(--border,#888) 70%,transparent);border-radius:6px;background:transparent;color:var(--muted-foreground,#71717a);font-size:11px;cursor:pointer;line-height:1.3}
      .agy-qt-tool-btn:hover{color:var(--foreground,inherit);background:color-mix(in srgb,var(--foreground,#888) 6%,transparent)}
      .agy-qt-tool-drawer{margin:4px 0 6px;padding:6px 8px;border-radius:8px;border:1px solid color-mix(in srgb,var(--border,#888) 65%,transparent);background:color-mix(in srgb,var(--secondary,#888) 28%,transparent);font-size:12px}
      .agy-qt-disclosure-btn{display:flex;align-items:center;gap:5px;width:100%;padding:3px 4px;border:0;border-radius:5px;background:transparent;color:var(--muted-foreground,#71717a);font-size:12px;cursor:pointer;text-align:left}
      .agy-qt-disclosure-btn:hover{color:var(--foreground,inherit);background:color-mix(in srgb,var(--foreground,#888) 5%,transparent)}
      .agy-qt-pre{margin:4px 0;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,var(--secondary,#888) 60%,transparent);color:var(--foreground,inherit);font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}
      .agy-qt-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border:0;border-radius:5px;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;padding:0}
      .agy-qt-icon-btn:hover{color:var(--foreground,inherit);background:color-mix(in srgb,var(--foreground,#888) 8%,transparent)}
      .agy-qt-sub-btn{display:flex;flex-direction:column;gap:3px;width:100%;padding:5px 6px;border:0;border-radius:7px;background:transparent;color:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
      .agy-qt-sub-btn:hover{background:color-mix(in srgb,var(--foreground,#888) 6%,transparent)}
      .agy-qt-spin{animation:agy-qt-spin 0.9s linear infinite}
      @keyframes agy-qt-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
    `;
    let styleEl = document.getElementById(STYLE_ID);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = css;

    // ---- Floating Tooltip ----
    const tipEl = document.createElement('div');
    tipEl.className = 'agy-qt-tip';
    document.body.appendChild(tipEl);
    let activeTipTarget = null;

    function positionTip(target) {
      const text = target?.getAttribute?.('data-qt-tip');
      if (!text || !target.isConnected) {
        tipEl.removeAttribute('data-visible');
        activeTipTarget = null;
        return;
      }
      tipEl.textContent = text;
      tipEl.setAttribute('data-visible', 'true');
      const rect = target.getBoundingClientRect();
      const tipRect = tipEl.getBoundingClientRect();
      const place = target.getAttribute('data-qt-tip-place') || 'top';
      let left = rect.left + rect.width / 2 - tipRect.width / 2;
      let top = rect.top - tipRect.height - 6;
      if (place === 'left') {
        left = rect.left - tipRect.width - 8;
        top = rect.top + rect.height / 2 - tipRect.height / 2;
      } else if (place === 'right') {
        left = rect.right + 8;
        top = rect.top + rect.height / 2 - tipRect.height / 2;
      } else if (top < 8) {
        top = rect.bottom + 6;
      }
      left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
      top = Math.max(8, Math.min(window.innerHeight - tipRect.height - 8, top));
      tipEl.style.left = `${Math.round(left)}px`;
      tipEl.style.top = `${Math.round(top)}px`;
    }

    const onTipOver = e => {
      const target = e.target?.closest?.('[data-qt-tip]');
      if (!target) return;
      activeTipTarget = target;
      positionTip(target);
    };
    const onTipOut = e => {
      if (!activeTipTarget) return;
      const related = e.relatedTarget?.closest?.('[data-qt-tip]');
      if (related === activeTipTarget) return;
      tipEl.removeAttribute('data-visible');
      activeTipTarget = null;
    };
    document.addEventListener('mouseover', onTipOver, true);
    document.addEventListener('mouseout', onTipOut, true);

    // ---- React Fiber & Antigravity Store Adapter ----
    let cachedFiberKey = '';
    function fiberOf(el) {
      if (!el || typeof el !== 'object') return null;
      if (cachedFiberKey && Object.hasOwn(el, cachedFiberKey)) return el[cachedFiberKey];
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      if (key) cachedFiberKey = key;
      return key ? el[key] : null;
    }

    function providersOf(el) {
      const out = [];
      for (let node = fiberOf(el); node; node = node.return) {
        if (node.tag === 10 && node.memoizedProps?.value !== undefined) {
          out.push(node.memoizedProps.value);
        }
      }
      return out;
    }

    const pageAnchor = () =>
      document.querySelector('[data-testid="model-selector-trigger"]') ||
      document.querySelector('[aria-label="Message input"],[data-testid="agent-input-box"]') ||
      document.querySelector('#root')?.firstElementChild ||
      document.body?.firstElementChild;

    let cachedStore = null;
    let unsubStore = null;

    function getReduxStore() {
      if (cachedStore && typeof cachedStore.getState === 'function') return cachedStore;
      const found = providersOf(pageAnchor()).map(v => v?.store).find(s => s?.getState && s?.dispatch);
      if (found) {
        cachedStore = found;
        try {
          unsubStore?.();
          unsubStore = found.subscribe(() => {
            if (disposed) return;
            syncQuotaFromStore();
            scheduleMount(40);
          });
        } catch {}
      }
      return found || null;
    }

    function getQuotaService() {
      const list = providersOf(pageAnchor());
      const legacy = list.find(v => typeof v?.forkConversation === 'function' && typeof v?.retrieveUserQuotaSummary === 'function');
      if (legacy) return { fn: force => legacy.retrieveUserQuotaSummary(force ? { forceRefresh: true } : {}) };
      const ccs = list.find(v => typeof v?.core?.cloudCodeService?.retrieveUserQuotaSummary === 'function')?.core?.cloudCodeService ||
        list.find(v => typeof v?.cloudCodeService?.retrieveUserQuotaSummary === 'function')?.cloudCodeService;
      if (ccs) return { fn: force => ccs.retrieveUserQuotaSummary(Boolean(force)) };
      return null;
    }

    function currentModelLabel() {
      const el = document.querySelector('[data-testid="model-selector-trigger"]');
      if (el?.textContent?.trim()) return el.textContent.trim();
      const ctx = providersOf(pageAnchor()).find(v => v?.cascadeContext);
      return ctx?.cascadeContext?.state?.selectedModel?.label || '';
    }

    const SAFE_CONV_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
    function extractConvId(pathname) {
      const m = String(pathname || '').match(/^\/c\/([^/?#]+)/);
      if (!m) return '';
      const first = m[1].split('+')[0];
      try {
        const decoded = decodeURIComponent(first);
        return SAFE_CONV_RE.test(decoded) ? decoded : '';
      } catch {
        return '';
      }
    }
    const currentConvId = () => extractConvId(location.pathname);

    function readStepIndex(metaObj) {
      const n = metaObj?.sourceTrajectoryStepInfo?.stepIndex ?? metaObj?.stepIndex;
      return Number.isInteger(n) ? n : null;
    }

    function findTurnForResponse(response, convData) {
      const turns = convData?.turns;
      if (!Array.isArray(turns) || !turns.length) return null;
      let sawSteps = false;
      for (let f = fiberOf(response); f; f = f.return) {
        const steps = f.memoizedProps?.container?.steps;
        if (Array.isArray(steps) && steps.length) {
          sawSteps = true;
          const userStep = steps.find(s => s?.step?.case === 'userInput');
          if (userStep) {
            const idx = readStepIndex(userStep.metadata);
            if (idx != null) {
              const matched = turns.find(t => t.stepIndexStart === idx);
              if (matched) return matched;
            }
          }
          const lastIdx = readStepIndex(steps.at(-1)?.metadata);
          if (lastIdx != null) {
            const matched = turns.find(t => t.stepIndexStart <= lastIdx && t.stepIndexEnd >= lastIdx);
            if (matched) return matched;
          }
          break;
        }
      }
      if (!sawSteps) {
        const regular = turns.filter(t => !t.isCompactionTurn);
        const all = [...document.querySelectorAll('[data-testid="agent-response"]')];
        const i = all.indexOf(response);
        if (i >= 0 && regular.length === all.length) return regular[i] || null;
      }
      return null;
    }

    // ---- Quota State ----
    let quotaGroups = [];
    let quotaFetchedAt = 0;
    let quotaRefreshing = false;

    function applyQuotaGroups(raw) {
      const groups = Array.isArray(raw?.groups) ? raw.groups : (Array.isArray(raw) ? raw : null);
      if (!groups || !groups.length) return false;
      const sig = JSON.stringify(groups.map(g => [
        g.displayName,
        (g.buckets || []).map(b => [b.bucketId, QH.readBucketFraction(b), QH.readBucketResetMs(b)])
      ]));
      if (sig === applyQuotaGroups.lastSig) return false;
      applyQuotaGroups.lastSig = sig;
      quotaGroups = groups;
      quotaFetchedAt = Date.now();
      const normalizedGroups = groups.map(g => ({
        displayName: String(g?.displayName || ''),
        buckets: (Array.isArray(g?.buckets) ? g.buckets : [])
          .filter(b => b && b.disabled !== true)
          .map(b => {
            const frac = QH.readBucketFraction(b);
            return {
              bucketId: String(b?.bucketId || ''),
              window: QH.readBucketWindow(b),
              remainingFraction: frac,
              resetTimeMs: QH.readBucketResetMs(b, frac),
              description: typeof b?.description === 'string' ? b.description : ''
            };
          })
      }));
      void callHost('quota.sync', { fetchedAtMs: quotaFetchedAt, groups: normalizedGroups }).catch(() => {});
      emit();
      scheduleMount(20);
      return true;
    }

    function syncQuotaFromStore() {
      const st = getReduxStore();
      const entry = st?.getState?.()?.modelQuotaApi?.queries?.all;
      if (entry?.data?.groups?.length) {
        applyQuotaGroups(entry.data);
      }
    }

    async function refreshQuota(force = false) {
      if (disposed || quotaRefreshing) return;
      quotaRefreshing = true;
      emit();
      try {
        const svc = getQuotaService();
        if (svc) {
          const res = await svc.fn(force);
          const payload = res?.response || res?.data || res;
          if (payload?.groups?.length) {
            applyQuotaGroups(payload);
            return;
          }
        }
        syncQuotaFromStore();
      } catch {
        syncQuotaFromStore();
      } finally {
        quotaRefreshing = false;
        emit();
      }
    }

    // ---- Session Telemetry State ----
    const sessionCache = new Map();
    const inflightSession = new Map();
    const toolDetailsCache = new Map();
    const subagentStatsCache = new Map();
    const subagentFetchedSig = new Map();
    let inflightSubagents = false;

    function parentIdOfSummary(entry) {
      if (!entry || typeof entry !== 'object') return '';
      const meta = entry.trajectoryMetadata || {};
      return String(
        meta.parentConversationId ||
        entry.parentConversationId ||
        meta.parentCascadeId ||
        entry.parentCascadeId ||
        ''
      ).trim();
    }

    function collectSubagents(conversationId, sessionData) {
      if (!conversationId) return [];
      const state = getReduxStore()?.getState?.();
      const summaries = state?.trajectorySummaries?.summaries || {};
      const statusOf = id => {
        const entry = summaries[id];
        if (!entry) return 'done';
        return entry.killed ? 'killed' : (entry.running ? 'running' : 'done');
      };
      const result = [];
      const seen = new Set();

      if (Array.isArray(sessionData?.subagents)) {
        for (const node of sessionData.subagents) {
          const id = String(node?.id || '').trim();
          if (!id || id === conversationId || !SAFE_CONV_RE.test(id) || seen.has(id)) continue;
          seen.add(id);
          const entry = summaries[id];
          const rawTitle = String(node.title || '').trim();
          const title = (rawTitle && rawTitle !== 'Subagent')
            ? rawTitle
            : String(entry?.trajectoryMetadata?.subagentSpec?.role || entry?.summary || node.role || node.typeName || 'Subagent').trim();
          result.push({
            id,
            parentId: node.parentId || conversationId,
            depth: Number.isInteger(node.depth) && node.depth > 0 ? node.depth : 1,
            role: node.role || '',
            typeName: node.typeName || '',
            title,
            status: statusOf(id),
            stepCount: Number(entry?.stepCount || 0),
            createdAtMs: Number.isFinite(node.createdAtMs) ? node.createdAtMs : null,
            hasBackendStats: true,
            stats: node
          });
        }
      }

      // Strict ancestor-chain Redux fallback only (never scrape sidebar DOM) for newly spawned subagents not yet on disk.
      const relativeDepthOf = id => {
        let cur = id;
        for (let depth = 1; depth <= 8 && cur; depth++) {
          const item = summaries[cur];
          if (!item) return 0;
          const parent = parentIdOfSummary(item);
          if (parent === conversationId) return depth;
          if (!parent || parent === cur) return 0;
          cur = parent;
        }
        return 0;
      };
      const extras = [];
      for (const [id, entry] of Object.entries(summaries)) {
        if (!entry || id === conversationId || !SAFE_CONV_RE.test(id) || seen.has(id)) continue;
        const relDepth = relativeDepthOf(id);
        if (!relDepth) continue;
        seen.add(id);
        const meta = entry.trajectoryMetadata || {};
        const spec = meta.subagentSpec || {};
        const createdSec = Number(meta.createdAt?.seconds || entry.createdTime?.seconds || 0);
        extras.push({
          id,
          parentId: parentIdOfSummary(entry) || conversationId,
          depth: relDepth,
          role: String(spec.role || '').trim(),
          typeName: String(spec.typeName || '').trim(),
          title: String(spec.role || entry.summary || spec.typeName || 'Subagent').trim(),
          status: statusOf(id),
          stepCount: Number(entry.stepCount || 0),
          createdAtMs: createdSec > 0 ? createdSec * 1000 : null,
          hasBackendStats: false,
          stats: null
        });
      }
      if (!extras.length) return result;
      extras.sort((a, b) => ((a.createdAtMs || Infinity) - (b.createdAtMs || Infinity)) || a.id.localeCompare(b.id));
      const kidsByParent = new Map();
      const addKid = item => {
        const pid = item.parentId || conversationId;
        if (!kidsByParent.has(pid)) kidsByParent.set(pid, []);
        kidsByParent.get(pid).push(item);
      };
      for (const item of result) addKid(item);
      for (const item of extras) addKid(item);
      const merged = [];
      const visited = new Set([conversationId]);
      const walk = (pid, depth) => {
        if (depth > 8) return;
        for (const child of kidsByParent.get(pid) || []) {
          if (visited.has(child.id)) continue;
          visited.add(child.id);
          merged.push({ ...child, depth });
          walk(child.id, depth + 1);
        }
      };
      walk(conversationId, 1);
      for (const item of [...result, ...extras]) {
        if (!visited.has(item.id)) {
          visited.add(item.id);
          merged.push(item);
        }
      }
      return merged;
    }

    function openSubagentNode(subId) {
      if (!subId) return false;
      for (const node of document.querySelectorAll('[data-testid="subagent-node"][data-cascade-id]')) {
        if (node.dataset?.cascadeId === subId && typeof node.click === 'function') {
          node.click();
          return true;
        }
      }
      return false;
    }

    function ensureSubagentStats(subs) {
      if (disposed || inflightSubagents || !Array.isArray(subs) || !subs.length) return;
      const pending = [];
      const sigMap = new Map();
      for (const s of subs) {
        if (s.hasBackendStats) continue;
        const sig = `${s.status}:${s.stepCount}`;
        sigMap.set(s.id, sig);
        const isActive = s.status === 'running';
        if (!subagentFetchedSig.has(s.id) || subagentFetchedSig.get(s.id) !== sig || isActive) {
          pending.push(s.id);
        }
      }
      if (!pending.length) return;
      const batch = pending.slice(0, 48);
      inflightSubagents = true;
      void callHost('subagents.stats', { conversationIds: batch })
        .then(res => {
          if (disposed || !res?.ok || !res.items) return;
          for (const id of batch) subagentFetchedSig.set(id, sigMap.get(id));
          let changed = false;
          for (const [id, item] of Object.entries(res.items)) {
            subagentStatsCache.set(id, item);
            changed = true;
          }
          if (changed) emit();
        })
        .catch(() => {})
        .finally(() => { inflightSubagents = false; });
    }

    async function fetchSessionState(cid, { force = false } = {}) {
      if (disposed || !cid || !SAFE_CONV_RE.test(cid)) return null;
      if (!force && inflightSession.has(cid)) return inflightSession.get(cid);
      const task = callHost('session.state', { conversationId: cid, force })
        .then(res => {
          if (disposed || !res?.ok || !res.data) return null;
          const prev = sessionCache.get(cid);
          const subs = Array.isArray(res.data.subagents) ? res.data.subagents : [];
          const subSig = subs.map(s => `${s.id}:${s.contextWindow?.usedTokens ?? ''}:${s.telemetry?.totalTokens ?? ''}:${s.telemetry?.requestCount ?? ''}:${s.costUsd ?? ''}:${s.subtreeCostUsd ?? ''}`).join(',');
          const lastTurn = res.data.turns?.at(-1);
          const nextSig = JSON.stringify([
            res.data.contextWindow?.usedTokens,
            res.data.contextWindow?.maxTokens,
            res.data.telemetry?.requestCount,
            res.data.telemetry?.latestTps,
            res.data.telemetry?.totalTokens,
            res.data.costUsd,
            res.data.subagentCostUsd,
            res.data.telemetry?.subagentRequestCount,
            res.data.telemetry?.subagentTotalTokens,
            res.data.turns?.length,
            lastTurn?.status,
            lastTurn?.durationMs,
            lastTurn?.toolCallCount,
            lastTurn?.subagentCostUsd,
            lastTurn?.cumulativeCostUsd,
            subSig
          ]);
          sessionCache.set(cid, { data: res.data, sig: nextSig, fetchedAt: Date.now() });
          if (prev?.sig !== nextSig) {
            emit();
            scheduleMount(20);
          }
          return res.data;
        })
        .catch(() => null)
        .finally(() => {
          if (inflightSession.get(cid) === task) inflightSession.delete(cid);
        });
      inflightSession.set(cid, task);
      return task;
    }

    async function fetchTurnToolDetails(cid, stepIndexStart, cacheKeyOverride = '') {
      const key = cacheKeyOverride || `${cid}:${stepIndexStart}`;
      if (toolDetailsCache.has(key)) return toolDetailsCache.get(key);
      const res = await callHost('turn.toolDetails', { conversationId: cid, stepIndexStart }, 25000);
      if (!res?.ok) throw new Error(res?.error || 'Failed to load tool details');
      const groups = Array.isArray(res.toolGroups) ? res.toolGroups : [];
      toolDetailsCache.set(key, groups);
      if (toolDetailsCache.size > 48) toolDetailsCache.delete(toolDetailsCache.keys().next().value);
      return groups;
    }

    // ---- Shared UI Primitives ----
    function Chevron({ open = false, size = 12 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { transform: open ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform .14s ease', flexShrink: 0 },
        'aria-hidden': true
      }, h('path', { d: 'M6 4l4 4-4 4' }));
    }

    function RefreshIcon({ spinning = false, size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        className: spinning ? 'agy-qt-spin' : undefined,
        'aria-hidden': true
      },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('polyline', { points: '21 3 21 9 15 9' })
      );
    }

    function QtPopover({ trigger, width = 300, testId, children }) {
      const [open, setOpen] = R.useState(false);
      const [pos, setPos] = R.useState({ left: 10, bottom: 10, top: null, maxHeight: 420 });
      const triggerRef = R.useRef(null);
      const panelRef = R.useRef(null);

      const updatePos = R.useCallback(() => {
        const anchor = triggerRef.current;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const pad = 10;
        const gap = 8;
        const spaceAbove = rect.top - pad - gap;
        const spaceBelow = window.innerHeight - rect.bottom - pad - gap;
        const placeAbove = spaceAbove >= 160 || spaceAbove >= spaceBelow;
        const clampedWidth = Math.min(width, Math.max(200, window.innerWidth - pad * 2));
        let left = rect.right - clampedWidth;
        if (left < pad) left = rect.left;
        left = Math.max(pad, Math.min(window.innerWidth - clampedWidth - pad, left));
        const maxCap = Math.round(window.innerHeight * 0.78);
        if (placeAbove) {
          setPos({
            left: Math.round(left),
            bottom: Math.max(pad, Math.round(window.innerHeight - rect.top + gap)),
            top: null,
            maxHeight: Math.max(140, Math.min(maxCap, Math.floor(spaceAbove)))
          });
        } else {
          setPos({
            left: Math.round(left),
            top: Math.max(pad, Math.round(rect.bottom + gap)),
            bottom: null,
            maxHeight: Math.max(140, Math.min(maxCap, Math.floor(spaceBelow)))
          });
        }
      }, [width]);

      R.useEffect(() => {
        if (!open) return;
        updatePos();
        const raf = requestAnimationFrame(updatePos);
        const onDown = e => {
          if (triggerRef.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
          setOpen(false);
        };
        const onKey = e => { if (e.key === 'Escape') setOpen(false); };
        const onResize = () => updatePos();
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', onResize);
        return () => {
          cancelAnimationFrame(raf);
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey, true);
          window.removeEventListener('resize', onResize);
        };
      }, [open, updatePos]);

      return h(R.Fragment, null,
        h('span', {
          ref: triggerRef,
          style: { display: 'inline-flex', alignItems: 'center' },
          onClick: e => { e.stopPropagation(); setOpen(prev => !prev); }
        }, trigger),
        open && createPortal(
          h('div', {
            ref: panelRef,
            className: 'agy-qt-popover',
            'data-testid': testId,
            role: 'dialog',
            style: {
              width: Math.min(width, Math.max(200, window.innerWidth - 20)),
              left: pos.left,
              ...(pos.bottom != null ? { bottom: pos.bottom } : { top: pos.top }),
              maxHeight: pos.maxHeight
            },
            onClick: e => e.stopPropagation()
          }, children),
          document.body
        )
      );
    }

    function Disclosure({ label, defaultOpen = false, onOpen, children }) {
      const [open, setOpen] = R.useState(defaultOpen);
      const toggle = e => {
        e?.stopPropagation?.();
        setOpen(prev => {
          const next = !prev;
          if (next) onOpen?.();
          return next;
        });
      };
      return h('div', null,
        h('button', { type: 'button', className: 'agy-qt-disclosure-btn', 'aria-expanded': open, onClick: toggle },
          h(Chevron, { open }),
          typeof label === 'string' ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label) : label
        ),
        open && h('div', { style: { paddingLeft: 12 } }, children)
      );
    }

    // ---- Icons ----
    function ContextRingIcon({ percent, size = 16 }) {
      const clamped = Math.min(100, Math.max(0, percent ?? 0));
      const circ = 40.84;
      return h('svg', { width: size, height: size, viewBox: '0 0 18 18', style: { flexShrink: 0 }, 'aria-hidden': true },
        h('circle', { cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.22, strokeWidth: 2 }),
        clamped > 0 && h('circle', {
          cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: 'currentColor', strokeWidth: 2,
          strokeLinecap: 'round', strokeDasharray: circ, strokeDashoffset: circ * (1 - clamped / 100),
          transform: 'rotate(-90 9 9)'
        })
      );
    }

    function SpeedDialIcon({ tps, size = 16 }) {
      const deg = tps == null
        ? -80
        : Math.round(Math.max(-105, Math.min(105, -105 + (Math.log1p(Math.max(0, Number(tps)) / 15) / Math.log1p(240 / 15)) * 210)));
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', style: { flexShrink: 0 }, 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 9.1, strokeWidth: 2.15 }),
        h('path', { d: 'M7.7 16.3a6.1 6.1 0 1 1 8.6 0', strokeWidth: 1.55, strokeOpacity: 0.35 }),
        h('line', { x1: 12, y1: 12.2, x2: 12, y2: 6.4, strokeWidth: 2, style: { transformOrigin: '12px 12.2px', transform: `rotate(${deg}deg)`, transition: 'transform 220ms ease-out' } }),
        h('circle', { cx: 12, cy: 12.2, r: 1.5, fill: 'currentColor', stroke: 'none' })
      );
    }

    function QuotaRingIcon({ percent, size = 16 }) {
      const clamped = Math.min(100, Math.max(0, percent ?? 0));
      const circ = 40.84;
      return h('svg', { width: size, height: size, viewBox: '0 0 18 18', style: { flexShrink: 0 }, 'aria-hidden': true },
        h('circle', { cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.2, strokeWidth: 1.9 }),
        h('circle', {
          cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.9,
          strokeLinecap: 'round', strokeDasharray: circ, strokeDashoffset: circ * (1 - clamped / 100),
          transform: 'rotate(-90 9 9)'
        }),
        h('path', { d: 'M9.6 5.5L7.1 9.4H9.1L8.4 12.5L10.9 8.6H8.9Z', fill: 'currentColor' })
      );
    }

    function DualQuotaRingIcon({ outerPercent, innerPercent, outerColor, innerColor, muted = false, size = 17 }) {
      const o = Math.min(100, Math.max(0, outerPercent ?? 0));
      const i = Math.min(100, Math.max(0, innerPercent ?? 0));
      const oStroke = outerColor || 'currentColor';
      const iStroke = innerColor || 'currentColor';
      const oCirc = 46.5;
      const iCirc = 25.76;
      return h('svg', { width: size, height: size, viewBox: '0 0 18 18', style: { flexShrink: 0 }, 'aria-hidden': true },
        h('circle', { cx: 9, cy: 9, r: 7.4, fill: 'none', stroke: oStroke, strokeOpacity: 0.2, strokeWidth: 2 }),
        o > 0 && h('circle', {
          cx: 9, cy: 9, r: 7.4, fill: 'none', stroke: oStroke, strokeWidth: 2,
          strokeLinecap: 'round', strokeDasharray: oCirc, strokeDashoffset: oCirc * (1 - o / 100),
          transform: 'rotate(-90 9 9)'
        }),
        h('circle', { cx: 9, cy: 9, r: 4.1, fill: 'none', stroke: iStroke, strokeOpacity: muted ? 0.16 : 0.22, strokeWidth: 2 }),
        i > 0 && h('circle', {
          cx: 9, cy: 9, r: 4.1, fill: 'none', stroke: iStroke, strokeOpacity: muted ? 0.72 : 1, strokeWidth: 2,
          strokeLinecap: 'round', strokeDasharray: iCirc, strokeDashoffset: iCirc * (1 - i / 100),
          transform: 'rotate(-90 9 9)'
        })
      );
    }

    // ---- Feature: Context Details Popover ----
    const CATEGORY_COLORS = {
      'System Prompt': '#6366F1',
      'Tools': '#F59E0B',
      'Skills': '#EC4899',
      'Chat Messages': '#10B981',
      'Files': '#3B82F6',
      'Input Context': '#3B82F6'
    };
    const FALLBACK_COLORS = ['#3B82F6', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#14B8A6'];

    function ContextDetails({ data }) {
      useRevision();
      const [hoveredKey, setHoveredKey] = R.useState(null);
      const [expanded, setExpanded] = R.useState({});
      const cw = data?.contextWindow || {};
      const categories = Array.isArray(cw.categories) ? cw.categories : [];
      const nonFree = categories.map((c, idx) => ({ c, idx })).filter(({ c }) => c.key !== 'free');
      const colorFor = (c, idx) => c.key === 'free' ? 'var(--secondary, rgba(128,128,128,.2))' : (CATEGORY_COLORS[c.label] || FALLBACK_COLORS[idx % FALLBACK_COLORS.length]);
      const usedTotal = nonFree.reduce((s, { c }) => s + Math.max(0, Number(c.tokens) || 0), 0);
      const segPct = c => (c.percent != null ? Number(c.percent) : (usedTotal > 0 ? (Number(c.tokens) || 0) / usedTotal * 100 : 0));

      const stepTotalIn = (cw.cacheReadTokens || 0) + (cw.inputTokens || 0);
      const cachePct = stepTotalIn > 0 ? Math.min(100, Math.max(0, cw.cacheReadTokens / stepTotalIn * 100)) : 0;
      const newPct = stepTotalIn > 0 ? Math.max(0, 100 - cachePct) : 0;
      const multiModels = Array.isArray(cw.models) ? cw.models : [];
      const activeCid = data?.conversationId || currentConvId();
      const subagents = collectSubagents(activeCid, data);
      const subagentKey = subagents.map(s => `${s.id}:${s.hasBackendStats ? 1 : 0}:${s.status}:${s.stepCount}`).join('|');
      const hasExtras = subagents.some(m => !m.hasBackendStats);
      const subagentTotalCost = (!hasExtras && data?.subagentCostUsd != null)
        ? data.subagentCostUsd
        : (() => {
            let sum = 0;
            let priced = false;
            for (const m of subagents) {
              const c = (m.stats || subagentStatsCache.get(m.id))?.costUsd;
              if (c != null && Number.isFinite(c)) { sum += c; priced = true; }
            }
            return priced ? sum : (data?.subagentCostUsd ?? null);
          })();

      R.useEffect(() => {
        if (subagents.some(s => !s.hasBackendStats)) ensureSubagentStats(subagents);
      }, [activeCid, subagentKey]);

      return h('div', { style: { padding: '10px 10px 8px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 } },
          h('span', { className: 'agy-qt-muted', style: { fontSize: 11.5 } }, ui('上下文窗口', 'Context Window')),
          cw.compactedPending
            ? h('span', { className: 'agy-qt-badge', style: { color: 'var(--primary)' } }, ui('刚完成压缩（估）', 'Compacted (est.)'))
            : cw.compactions > 0 && h('span', { className: 'agy-qt-badge' }, ui(`已压缩 ${cw.compactions} 次`, `Compacted ${cw.compactions}x`))
        ),
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8, fontVariantNumeric: 'tabular-nums' } },
          h('span', { style: { fontSize: 14, fontWeight: 600 } },
            cw.usedPercent == null
              ? `${cw.compactedPending ? '≈' : ''}${fmtTokens(cw.usedTokens)}`
              : ui(`${cw.compactedPending ? '约已使用 ' : '已使用 '}${cw.usedPercent}%`, `${cw.compactedPending ? '~' : ''}${cw.usedPercent}% used`)
          ),
          h('span', { className: 'agy-qt-muted', style: { fontSize: 11.5 } },
            cw.maxTokens == null ? fmtTokens(cw.usedTokens) : `${fmtTokens(cw.usedTokens)} / ${fmtTokens(cw.maxTokens)}`
          )
        ),
        h('div', { style: { display: 'flex', height: 7, gap: 1, borderRadius: 999, overflow: 'hidden', background: 'var(--secondary, rgba(128,128,128,.18))', marginBottom: 8 } },
          ...nonFree.filter(({ c }) => segPct(c) > 0).map(({ c, idx }) => {
            const key = c.key || c.label;
            return h('span', {
              key,
              className: 'agy-qt-ctx-seg',
              'data-dimmed': hoveredKey && hoveredKey !== key ? 'true' : undefined,
              onMouseEnter: () => setHoveredKey(key),
              onMouseLeave: () => setHoveredKey(null),
              style: { width: `${Math.max(0.5, segPct(c))}%`, background: colorFor(c, idx) }
            });
          })
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1 } },
          ...categories.map((c, idx) => {
            const key = c.key || c.label;
            const kids = c.key === 'free' ? [] : (Array.isArray(c.children) ? c.children : []);
            const isOpen = Boolean(expanded[key]);
            const label = c.key === 'free' ? ui('剩余空间', 'Free Space') : (c.label === 'Input Context' ? ui('输入上下文', 'Input Context') : c.label);
            return h(R.Fragment, { key },
              h(kids.length ? 'button' : 'div', {
                type: kids.length ? 'button' : undefined,
                className: 'agy-qt-ctx-row',
                'data-expandable': kids.length ? 'true' : undefined,
                'data-dimmed': hoveredKey && hoveredKey !== key ? 'true' : undefined,
                onMouseEnter: () => setHoveredKey(key),
                onMouseLeave: () => setHoveredKey(null),
                onClick: kids.length ? () => setExpanded(prev => ({ ...prev, [key]: !prev[key] })) : undefined
              },
                h('span', { style: { width: 9, height: 9, borderRadius: 2.5, flexShrink: 0, background: colorFor(c, idx) } }),
                h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 } },
                  label,
                  kids.length > 0 && h(Chevron, { open: isOpen, size: 11 })
                ),
                h('span', { className: 'agy-qt-muted' }, fmtTokens(c.tokens)),
                h('span', { style: { minWidth: 38, textAlign: 'right' } }, c.percent == null ? '-' : `${Number(c.percent).toFixed(1)}%`)
              ),
              isOpen && kids.map((ch, ci) => h('div', { key: `${key}-${ci}`, className: 'agy-qt-ctx-child' },
                h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, 'data-qt-tip': ch.label }, ch.label),
                h('span', null, fmtTokens(ch.tokens)),
                h('span', { style: { minWidth: 38, textAlign: 'right' } }, ch.percent == null ? '-' : `${Number(ch.percent).toFixed(1)}%`)
              ))
            );
          })
        ),
        !cw.compactedPending && stepTotalIn > 0 && h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid color-mix(in srgb, var(--border, #888) 70%, transparent)' } },
          h('div', { style: { display: 'flex', height: 5, gap: 1, borderRadius: 999, overflow: 'hidden', marginBottom: 6 } },
            cachePct > 0 && h('span', { style: { width: `${cachePct.toFixed(1)}%`, background: 'var(--primary, #3b82f6)' } }),
            newPct > 0 && h('span', { style: { width: `${newPct.toFixed(1)}%`, background: 'var(--warning, #f59e0b)' } })
          ),
          h('div', { className: 'agy-qt-row', style: { padding: '2px 2px' } },
            h('span', { className: 'agy-qt-muted' }, ui('缓存复用上下文', 'Cached context')),
            h('span', null, `${fmtTokens(cw.cacheReadTokens)} (${cachePct.toFixed(1)}%)`)
          ),
          h('div', { className: 'agy-qt-row', style: { padding: '2px 2px' } },
            h('span', { className: 'agy-qt-muted' }, ui('本步新增输入', 'New input')),
            h('span', null, `${fmtTokens(cw.inputTokens)} (${newPct.toFixed(1)}%)`)
          )
        ),
        cw.hasOrchestrator && multiModels.length > 1 && h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid color-mix(in srgb, var(--border, #888) 70%, transparent)', display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { className: 'agy-qt-muted', style: { fontSize: 11 } }, ui('多模型上下文', 'Multi-model context')),
          ...multiModels.map(m => h('div', { key: m.key, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11.5 } },
              h('span', null, `${m.role === 'execution' ? `[${ui('执行', 'Exec')}] ` : m.role === 'planner' ? `[${ui('规划', 'Plan')}] ` : ''}${m.shortName}`),
              h('span', { className: 'agy-qt-muted' }, m.usedPercent != null ? `${m.usedPercent.toFixed(1)}%` : fmtTokens(m.usedTokens))
            ),
            h('div', { style: { height: 4, borderRadius: 999, background: 'var(--secondary, rgba(128,128,128,.2))', overflow: 'hidden' } },
              h('div', { style: { width: `${Math.min(100, Math.max(0, m.usedPercent ?? 0))}%`, height: '100%', background: m.isCurrent ? 'var(--primary, #3b82f6)' : 'var(--muted-foreground)' } })
            )
          ))
        ),
        subagents.length > 0 && h('div', {
          'data-testid': 'agy-qt-subagent-contexts',
          style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid color-mix(in srgb, var(--border, #888) 70%, transparent)', display: 'flex', flexDirection: 'column', gap: 4 }
        },
          h('div', { className: 'agy-qt-muted', style: { fontSize: 11, display: 'flex', justifyContent: 'space-between', fontVariantNumeric: 'tabular-nums' } },
            h('span', null, `${ui('子代理上下文', 'Subagent contexts')} (${subagents.length})`),
            options.showCost && subagentTotalCost != null && subagentTotalCost > 0 && h('span', { style: { fontWeight: 500 } }, `${ui('共', 'Total')} ~${fmtCost(subagentTotalCost)}`)
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 220, overflowY: 'auto' } },
            ...subagents.map(meta => {
              const s = meta.stats || subagentStatsCache.get(meta.id);
              const scw = s?.contextWindow || {};
              const stel = s?.telemetry || {};
              const pct = Math.min(100, Math.max(0, Number(scw.usedPercent) || 0));
              const barColor = scw.usedPercent >= 95 ? 'var(--error, #ef4444)' : scw.usedPercent >= 80 ? 'var(--warning, #f59e0b)' : 'var(--primary, #3b82f6)';
              const dotColor = meta.status === 'running' ? 'var(--primary, #3b82f6)' : meta.status === 'killed' ? 'var(--muted-foreground, #71717a)' : 'var(--success, #10b981)';
              const rightLabel = s
                ? (scw.usedPercent != null ? `${scw.usedPercent}%` : fmtTokens(scw.usedTokens))
                : '…';
              const selfCost = s?.costUsd ?? null;
              const subtreeCount = s?.subtreeCount || 0;
              const subtreeCost = s?.subtreeCostUsd ?? null;
              const metrics = [];
              if (s) {
                if (stel.totalTokens > 0) metrics.push(`${ui('消耗', 'Total')} ${fmtTokens(stel.totalTokens)}`);
                if (stel.cacheHitPercent != null) metrics.push(`${ui('缓存', 'Cache')} ${stel.cacheHitPercent}%`);
                if (stel.tps != null) metrics.push(`${stel.tps} tok/s`);
                if (options.showCost && selfCost != null && selfCost > 0) metrics.push(`~${fmtCost(selfCost)}`);
              }
              const subTip = [`${meta.title}${s?.modelName ? ` (${s.modelName})` : ''}`];
              if (options.showCost && subtreeCount > 0 && (selfCost != null || subtreeCost != null)) {
                subTip.push(`${ui('自身费用', 'Self')}: ${selfCost != null ? fmtCost(selfCost) : '-'} · ${ui('含下级共', 'Subtree')} (${subtreeCount}): ${subtreeCost != null ? fmtCost(subtreeCost) : '-'}`);
              } else if (options.showCost && selfCost != null) {
                subTip.push(`${ui('费用', 'Cost')}: ${fmtCost(selfCost)}`);
              }
              const indent = 6 + Math.min(Math.max(0, (meta.depth || 1) - 1), 3) * 14;
              return h('button', {
                key: meta.id,
                type: 'button',
                className: 'agy-qt-sub-btn',
                'data-testid': `agy-qt-subagent-ctx-${meta.id}`,
                'data-qt-tip': subTip.join('\n'),
                style: indent > 6 ? { paddingLeft: indent } : undefined,
                onClick: () => { openSubagentNode(meta.id); }
              },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' } },
                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 } },
                    meta.depth >= 2 && h('span', { className: 'agy-qt-muted', style: { fontSize: 10, lineHeight: 1, flexShrink: 0 } }, '└'),
                    h('span', { style: { width: 6, height: 6, borderRadius: 999, flexShrink: 0, background: dotColor } }),
                    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 } }, meta.title),
                    s?.shortModel && h('span', { className: 'agy-qt-badge', style: { fontSize: 10, padding: '0 4px', flexShrink: 0 } }, s.shortModel),
                    scw.compactions > 0 && h('span', { className: 'agy-qt-badge', style: { fontSize: 10, padding: '0 4px', flexShrink: 0 } }, `${scw.compactions}×`)
                  ),
                  h('span', { className: 'agy-qt-muted', style: { flexShrink: 0, fontWeight: 500 } }, rightLabel)
                ),
                s && h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, fontVariantNumeric: 'tabular-nums' } },
                  h('div', { style: { flex: 1, height: 4, borderRadius: 999, background: 'var(--secondary, rgba(128,128,128,.2))', overflow: 'hidden' } },
                    h('div', { style: { width: `${pct}%`, height: '100%', background: barColor, borderRadius: 999 } })
                  ),
                  h('span', { className: 'agy-qt-muted', style: { flexShrink: 0 } }, scw.maxTokens ? `${fmtTokens(scw.usedTokens)} / ${fmtTokens(scw.maxTokens)}` : fmtTokens(scw.usedTokens))
                ),
                metrics.length > 0 && h('div', { className: 'agy-qt-muted', style: { fontSize: 10.5, fontVariantNumeric: 'tabular-nums' } }, metrics.join(' · '))
              );
            })
          )
        )
      );
    }

    // ---- Feature: Speed & Telemetry Details Popover ----
    function SpeedDetails({ data }) {
      useRevision();
      const [hoverIdx, setHoverIdx] = R.useState(null);
      const stats = data?.telemetry || {};
      const series = Array.isArray(data?.requests) ? data.requests.filter(r => Number.isFinite(r?.tps) && r.tps > 0) : [];
      const modelBreakdown = Array.isArray(data?.modelBreakdown) ? data.modelBreakdown : [];
      const summary = data?.requestSummary || {};
      const w = 248;
      const ht = 68;
      const padX = 6;
      const padY = 6;
      const maxTps = Math.max(10, ...series.map(p => p.tps));
      const coords = series.map((pt, i) => {
        const x = series.length === 1 ? w / 2 : padX + (i / (series.length - 1)) * (w - padX * 2);
        const y = padY + (1 - pt.tps / maxTps) * (ht - padY * 2);
        const cy = pt.cacheHitPercent != null ? padY + (1 - Math.min(100, Math.max(0, pt.cacheHitPercent)) / 100) * (ht - padY * 2) : null;
        return { x, y, cy, pt, idx: i };
      });
      const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
      const areaPath = coords.length ? `${linePath} L${coords.at(-1).x.toFixed(1)} ${ht} L${coords[0].x.toFixed(1)} ${ht} Z` : '';
      const cacheCoords = coords.filter(c => c.cy != null);
      const cachePath = cacheCoords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)} ${c.cy.toFixed(1)}`).join(' ');
      const activePt = hoverIdx != null ? coords[hoverIdx] : null;
      const detailPt = activePt?.pt || series.at(-1) || null;

      return h('div', { style: { padding: '10px 6px 8px' } },
        h('div', { className: 'agy-qt-row', style: { paddingBottom: 6 } },
          h('span', { style: { fontWeight: 600 } }, ui('生成速度与遥测', 'Throughput & Telemetry')),
          h('span', { className: 'agy-qt-muted' }, stats.tps != null ? `${ui('均值', 'Avg')} ${stats.tps} tok/s` : '-')
        ),
        series.length > 0 && h('div', { style: { padding: '0 8px 6px' } },
          h('svg', {
            viewBox: `0 0 ${w} ${ht}`,
            style: { width: '100%', height: ht, display: 'block', cursor: 'crosshair', overflow: 'visible' },
            onMouseMove: ev => {
              const rect = ev.currentTarget.getBoundingClientRect();
              if (!rect.width || !coords.length) return;
              const relX = ((ev.clientX - rect.left) / rect.width) * w;
              let best = 0;
              let bestDist = Infinity;
              for (const c of coords) {
                const d = Math.abs(c.x - relX);
                if (d < bestDist) { bestDist = d; best = c.idx; }
              }
              setHoverIdx(best);
            },
            onMouseLeave: () => setHoverIdx(null)
          },
            coords.length > 1 && h('path', { d: areaPath, fill: 'color-mix(in srgb, var(--primary, #3b82f6) 14%, transparent)' }),
            coords.length > 1 && h('path', { d: linePath, fill: 'none', stroke: 'var(--primary, #3b82f6)', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
            cacheCoords.length > 1 && h('path', { d: cachePath, fill: 'none', stroke: 'var(--success, #10b981)', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', opacity: 0.9 }),
            !activePt && coords.length > 0 && h(R.Fragment, null,
              h('circle', { cx: coords.at(-1).x, cy: coords.at(-1).y, r: coords.length === 1 ? 3.5 : 2.6, fill: 'var(--primary, #3b82f6)' }),
              coords.at(-1).cy != null && coords.length === 1 && h('circle', { cx: coords.at(-1).x, cy: coords.at(-1).cy, r: 2.8, fill: 'var(--success, #10b981)' })
            ),
            activePt && h(R.Fragment, null,
              h('line', { x1: activePt.x, y1: 2, x2: activePt.x, y2: ht - 2, stroke: 'var(--foreground)', strokeWidth: 1, strokeDasharray: '2 2', opacity: 0.35 }),
              h('circle', { cx: activePt.x, cy: activePt.y, r: 3.3, fill: 'var(--background, #fff)', stroke: 'var(--primary, #3b82f6)', strokeWidth: 2 }),
              activePt.cy != null && h('circle', { cx: activePt.x, cy: activePt.cy, r: 2.8, fill: 'var(--background, #fff)', stroke: 'var(--success, #10b981)', strokeWidth: 1.8 })
            )
          ),
          detailPt && h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, marginTop: 4, fontVariantNumeric: 'tabular-nums' } },
            h('span', { style: { color: 'var(--primary, #3b82f6)', fontWeight: 600 } }, `#${detailPt.requestIndex} ${detailPt.tps} tok/s`),
            h('span', { className: 'agy-qt-muted' }, [
              detailPt.cacheHitPercent != null ? `${ui('缓存', 'Cache')} ${detailPt.cacheHitPercent}%` : '',
              detailPt.ttftMs != null ? `TTFT ${fmtLatency(detailPt.ttftMs)}` : '',
              detailPt.outputTokens ? `${ui('输出', 'Out')} ${fmtTokens(detailPt.outputTokens)}` : ''
            ].filter(Boolean).join(' · '))
          )
        ),
        h('div', { className: 'agy-qt-row' },
          h('span', { className: 'agy-qt-muted' }, ui('最新 / 峰值速度', 'Latest / Peak')),
          h('span', null, `${stats.latestTps ?? '-'} / ${stats.peakTps ?? '-'} tok/s`)
        ),
        h('div', { className: 'agy-qt-row' },
          h('span', { className: 'agy-qt-muted' }, ui('缓存命中率', 'Cache hit rate')),
          h('span', null, stats.cacheHitPercent == null ? '-' : `${stats.cacheHitPercent}%`)
        ),
        options.showCost && data?.costUsd != null && h('div', {
          className: 'agy-qt-row',
          'data-qt-tip': stats.subagentCount > 0
            ? ui(`含 ${stats.subagentCount} 个子代理；按官方标准 API 单价估算（输出含思考 Token）`, `Includes ${stats.subagentCount} subagents; estimated at standard API rates (output includes thinking)`)
            : ui('按官方标准 API 单价估算（输出含思考 Token）', 'Estimated at standard API rates (output includes thinking)')
        },
          h('span', { className: 'agy-qt-muted' }, ui('本次对话费用', 'Est. session cost')),
          h('span', { style: { fontWeight: 600 } }, fmtCost(data.costUsd))
        ),
        options.showCost && data?.costUsd != null && stats.subagentCount > 0 && (data?.subagentCostUsd != null || stats.subagentRequestCount > 0) && h('div', {
          className: 'agy-qt-row',
          style: { fontSize: 11, paddingTop: 0 }
        },
          h('span', { className: 'agy-qt-muted' }, `${ui('主对话 / 子代理', 'Main / Subagents')} (${stats.subagentCount})`),
          h('span', { className: 'agy-qt-muted' }, `${data?.mainCostUsd != null ? fmtCost(data.mainCostUsd) : '-'} / ${data?.subagentCostUsd != null ? fmtCost(data.subagentCostUsd) : '-'}`)
        ),
        h('div', { style: { padding: '2px 4px' } },
          h(Disclosure, { label: ui('更多统计', 'More statistics') },
            options.showCost && data?.cacheSavingsUsd > 0 && h('div', {
              className: 'agy-qt-row',
              'data-qt-tip': data?.subagentCacheSavingsUsd > 0
                ? `${ui('主对话', 'Main')}: ${fmtCost(data.mainCacheSavingsUsd || 0)} · ${ui('子代理', 'Subagents')}: ${fmtCost(data.subagentCacheSavingsUsd)}`
                : undefined
            }, h('span', { className: 'agy-qt-muted' }, ui('缓存节省', 'Cache savings')), h('span', null, fmtCost(data.cacheSavingsUsd))),
            h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('输入 Token', 'Input tokens')), h('span', null, fmtTokens(stats.inputTokens))),
            h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('缓存读取', 'Cache read')), h('span', null, fmtTokens(stats.cacheReadTokens))),
            h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('输出 Token', 'Output tokens')), h('span', null, fmtTokens(stats.outputTokens))),
            stats.thinkingTokens > 0 && h('div', { className: 'agy-qt-row' },
              h('span', { className: 'agy-qt-muted' }, ui('思考 Token', 'Thinking tokens')),
              h('span', null, stats.outputTokens > 0 ? `${fmtTokens(stats.thinkingTokens)} (${Math.min(100, Math.round(stats.thinkingTokens / stats.outputTokens * 100))}%)` : fmtTokens(stats.thinkingTokens))
            ),
            h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('请求 / 工具 / 错误', 'Reqs / Tools / Errs')), h('span', null, `${stats.requestCount || 0} / ${stats.toolCount || 0} / ${stats.errorCount || 0}`)),
            stats.subagentCount > 0 && (stats.subagentTotalTokens > 0 || stats.subagentRequestCount > 0) && h('div', {
              className: 'agy-qt-row',
              'data-qt-tip': `${ui('输入', 'In')} ${fmtTokens(stats.subagentInputTokens)} · ${ui('缓存', 'Cache')} ${fmtTokens(stats.subagentCacheReadTokens)} · ${ui('输出', 'Out')} ${fmtTokens(stats.subagentOutputTokens)}`
            },
              h('span', { className: 'agy-qt-muted' }, ui('子代理 Token / 请求', 'Subagent Tokens / Reqs')),
              h('span', null, `${fmtTokens(stats.subagentTotalTokens)} / ${stats.subagentRequestCount || 0}`)
            ),
            summary.totalRetries > 0 && h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('自动重试', 'Auto retries')), h('span', null, String(summary.totalRetries))),
            modelBreakdown.length > 1 && h('div', { style: { marginTop: 4, paddingTop: 4, borderTop: '1px solid color-mix(in srgb, var(--border, #888) 50%, transparent)' } },
              h('div', { className: 'agy-qt-muted', style: { fontSize: 10.5, padding: '0 8px 2px' } },
                (data?.modelBreakdownIncludesSubagents || stats.subagentRequestCount > 0)
                  ? ui('按模型分布 (含子代理)', 'By model (incl. subagents)')
                  : ui('按模型分布', 'By model')
              ),
              ...modelBreakdown.map(m => h('div', { key: m.id, className: 'agy-qt-row', 'data-qt-tip': `${m.modelName} · ${m.requestCount} reqs${m.avgTps ? ` · ${m.avgTps} tok/s` : ''}${options.showCost && m.costUsd != null ? ` · ${fmtCost(m.costUsd)}` : ''}` },
                h('span', { className: 'agy-qt-muted', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.shortName),
                h('span', null, `${fmtTokens(m.totalTokens)}${options.showCost && m.costUsd != null ? ` · ${fmtCost(m.costUsd)}` : ''}`)
              ))
            )
          )
        ),
        h('div', { className: 'agy-qt-sep' }),
        h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('模型用时', 'Model time')), h('span', null, fmtDuration(stats.modelTimeMs))),
        h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('工具用时', 'Tool time')), h('span', null, fmtDuration(stats.toolTimeMs))),
        h('div', { className: 'agy-qt-row' }, h('span', { className: 'agy-qt-muted' }, ui('平均首 Token 延迟', 'Avg TTFT')), h('span', null, fmtLatency(stats.avgTtftMs)))
      );
    }

    // ---- Feature: Composer Quota Popover ----
    function QuotaBar({ pct, color, expectedPct = null, paceTip = '' }) {
      const clamped = Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
      const hasTick = typeof expectedPct === 'number' && Number.isFinite(expectedPct);
      const tickPos = hasTick ? Math.min(98, Math.max(2, expectedPct)) : null;
      return h('div', {
        style: {
          position: 'relative', width: '100%', height: 6, borderRadius: 999,
          background: 'color-mix(in srgb, var(--foreground, #888) 12%, transparent)',
          overflow: hasTick ? 'visible' : 'hidden'
        },
        'data-qt-tip': hasTick && paceTip ? paceTip : undefined
      },
        clamped > 0 && h('div', { style: { width: `${clamped}%`, minWidth: 4, height: '100%', borderRadius: 999, background: color, transition: 'width .2s ease' } }),
        hasTick && h('span', {
          style: {
            position: 'absolute', left: `${tickPos.toFixed(1)}%`, top: -1.5, bottom: -1.5,
            width: 1.5, borderRadius: 1, transform: 'translateX(-50%)',
            background: 'color-mix(in srgb, var(--foreground, #888) 58%, transparent)'
          }
        })
      );
    }

    function ComposerQuotaDetails({ modelLabel }) {
      useRevision();
      const now = Date.now();
      const lang = options.language || 'zh-CN';
      const activeQuota = QH.resolveComposerQuota(quotaGroups, modelLabel, options.composerQuotaWindow);
      const rows = quotaGroups.map((group, idx) => {
        const metaInfo = QH.quotaGroupMeta(group, idx);
        const buckets = (Array.isArray(group?.buckets) ? group.buckets : [])
          .filter(b => b && b.disabled !== true)
          .map(b => {
            const frac = QH.readBucketFraction(b);
            if (frac == null) return null;
            const win = QH.readBucketWindow(b);
            const resetMs = QH.readBucketResetMs(b, frac);
            const pace = win === 'weekly' ? QH.weeklyPaceSummary({ ...b, remainingFraction: frac, resetTimeMs: resetMs }, now) : null;
            return { id: b.bucketId || `${idx}-${win}`, win, pct: Math.round(frac * 100), frac, resetMs, pace };
          })
          .filter(Boolean);
        const ordered = [...buckets.filter(b => b.win === '5h'), ...buckets.filter(b => b.win === 'weekly')];
        if (!ordered.length) return null;
        const isCurrent = Boolean(activeQuota?.groupName && group?.displayName === activeQuota.groupName);
        return { group, metaInfo, idx, ordered, isCurrent };
      }).filter(Boolean);

      const visibleRows = options.hideClaudeQuota
        ? (() => { const kept = rows.filter(r => r.isCurrent || r.metaInfo.key !== 'claude'); return kept.length ? kept : rows; })()
        : rows;

      return h('div', { style: { display: 'flex', flexDirection: 'column' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 12px 7px' } },
          h('span', { className: 'agy-qt-muted', style: { fontWeight: 600 } }, ui('账号额度', 'Account Quota')),
          h('button', {
            type: 'button', className: 'agy-qt-icon-btn', disabled: quotaRefreshing,
            'aria-label': ui('刷新额度', 'Refresh quota'),
            'data-qt-tip': ui('刷新当前账号额度', 'Refresh quota'),
            onClick: () => { void refreshQuota(true); }
          }, h(RefreshIcon, { spinning: quotaRefreshing }))
        ),
        visibleRows.length > 0
          ? visibleRows.map(({ group, metaInfo, idx, ordered, isCurrent }) => h('div', {
              key: group.displayName || idx,
              style: { borderTop: '1px solid color-mix(in srgb, var(--border, #888) 60%, transparent)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 7 }
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { width: 6, height: 6, borderRadius: 999, background: isCurrent ? 'var(--primary, #3b82f6)' : 'color-mix(in srgb, var(--muted-foreground) 45%, transparent)' } }),
                h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, metaInfo.compactName)
              ),
              ...ordered.map(b => {
                const winLabel = b.win === 'weekly' ? ui('周', 'Weekly') : '5h';
                const resetText = QH.formatCompactCountdown(b.resetMs, now, lang);
                const pctColor = b.pct < 10 ? 'var(--error, #ef4444)' : b.pct < 25 ? 'var(--warning, #d97706)' : undefined;
                const barColor = b.pct < 10 ? 'var(--error, #ef4444)' : b.pct < 25 ? 'var(--warning, #f59e0b)' : isCurrent ? 'var(--primary, #3b82f6)' : 'color-mix(in srgb, var(--primary, #3b82f6) 55%, var(--muted-foreground))';
                const pace = b.win === 'weekly' && b.pace && b.pace.status !== 'untouched' ? b.pace : null;
                const expPct = pace ? pace.expectedRemainingFraction * 100 : null;
                const paceTip = pace ? ui(`${pace.totalCycleDays} 天匀速参考剩余 ${Math.round(expPct)}%`, `${pace.totalCycleDays}d linear pace target: ${Math.round(expPct)}%`) : '';
                const deltaPct = pace ? Math.round(Math.abs(pace.deltaFraction) * 100) : 0;
                const statusText = !pace ? '' : pace.status === 'early' ? ui('周期刚开始', 'Cycle started') : pace.status === 'surplus' ? ui(`结余 +${deltaPct}%`, `+${deltaPct}% surplus`) : pace.status === 'fast' ? ui(`超前 ${deltaPct}%`, `${deltaPct}% over pace`) : ui('节奏平稳', 'Steady pace');
                const statusColor = !pace ? undefined : pace.status === 'surplus' ? 'var(--success, #10b981)' : pace.status === 'fast' ? 'var(--warning, #d97706)' : undefined;
                const showBudget = Boolean(pace && pace.status !== 'early');
                const dailyPct = pace ? (pace.dailyBudgetFraction * 100 < 1 && pace.dailyBudgetFraction > 0 ? '<1' : String(Math.round(pace.dailyBudgetFraction * 100))) : '';
                return h('div', { key: b.id, style: { display: 'flex', flexDirection: 'column', gap: 4, fontVariantNumeric: 'tabular-nums' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                    h('span', { className: 'agy-qt-muted', style: { fontSize: 11.5 } }, winLabel),
                    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
                      resetText && h('span', { className: 'agy-qt-muted', style: { fontSize: 11 } }, resetText),
                      h('span', { style: { fontWeight: 600, color: pctColor, minWidth: 32, textAlign: 'right' } }, `${b.pct}%`)
                    )
                  ),
                  h(QuotaBar, { pct: b.pct, color: barColor, expectedPct: expPct, paceTip }),
                  pace && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11 } },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between' }, 'data-qt-tip': paceTip },
                      h('span', { className: 'agy-qt-muted' }, ui(`第 ${pace.dayIndex} / ${pace.totalCycleDays} 天`, `Day ${pace.dayIndex} / ${pace.totalCycleDays}`)),
                      h('span', { style: { color: statusColor, fontWeight: 500 } }, statusText)
                    ),
                    showBudget && h('div', { className: 'agy-qt-muted', style: { display: 'flex', justifyContent: 'space-between' } },
                      h('span', null, pace.isFinalDay ? ui(`最后一天剩余 ${b.pct}%`, `Final day: ${b.pct}%`) : ui(`后续日均 ${dailyPct}%/天`, `Avg ${dailyPct}%/day`)),
                      pace.projectedDaysLeft != null && h('span', null, pace.willLastUntilReset ? ui('预计可撑至重置', 'Lasts until reset') : ui(`预计可撑 ${pace.projectedDaysLeft.toFixed(1)} 天`, `Est. ${pace.projectedDaysLeft.toFixed(1)}d`))
                    )
                  )
                );
              })
            ))
          : h('div', { className: 'agy-qt-muted', style: { padding: '10px 12px', borderTop: '1px solid color-mix(in srgb, var(--border, #888) 60%, transparent)' } }, ui('暂无可用额度数据', 'No quota data available'))
      );
    }

    // ---- Feature: Composer Indicators Bar (Context Ring + Speed + Quota) ----
    function ComposerIndicators({ data, modelLabel }) {
      useRevision();
      const hasConv = Boolean(data?.conversationId);
      const showCtx = Boolean(hasConv && options.contextRing);
      const showSpeed = Boolean(hasConv && options.speedStats);
      const quotaItems = options.composerQuota ? QH.resolveComposerQuotaItems(quotaGroups, modelLabel, options.composerQuotaWindow) : [];
      const showQuota = Boolean(options.composerQuota && quotaItems.length);
      if (!showCtx && !showSpeed && !showQuota) return null;

      const muted = options.composerIndicatorTone === 'muted';
      const compact = Boolean(options.composerIndicatorCompact);
      const cw = data?.contextWindow || {};
      const stats = data?.telemetry || {};

      const prefix = cw.compactedPending ? '≈' : '';
      const ringText = cw.usedPercent == null
        ? ((cw.usedTokens || 0) > 0 ? `${prefix}${fmtTokens(cw.usedTokens)}` : '')
        : (cw.usedPercent > 0 ? `${prefix}${cw.usedPercent}%` : ((cw.usedTokens || 0) > 0 ? `${prefix}<0.1%` : ''));
      const ringColor = muted ? undefined : (cw.usedPercent >= 95 ? 'var(--error, #ef4444)' : cw.usedPercent >= 80 ? 'var(--warning, #d97706)' : undefined);

      const liveSpeed = stats.latestTps ?? stats.tps ?? null;
      const speedColor = (muted || liveSpeed == null) ? undefined : (liveSpeed >= 60 ? 'var(--success, #10b981)' : liveSpeed < 25 ? 'var(--warning, #d97706)' : undefined);

      const quotaColor = pct => muted ? undefined : (pct < 20 ? 'var(--error, #ef4444)' : pct < 50 ? 'var(--warning, #d97706)' : 'var(--success, #10b981)');

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 2, marginLeft: 4 } },
        showCtx && h(QtPopover, {
          width: 316,
          testId: 'agy-qt-context-popover',
          trigger: h('button', {
            type: 'button', className: 'agy-qt-trigger', 'data-compact': compact ? 'true' : undefined,
            'data-testid': 'agy-qt-context-trigger',
            'aria-label': ui('上下文窗口', 'Context window'),
            style: { color: ringColor }
          },
            h(ContextRingIcon, { percent: cw.usedPercent }),
            !compact && ringText && h('span', { className: 'agy-qt-lbl' }, ringText)
          )
        }, h(ContextDetails, { data })),

        showSpeed && h(QtPopover, {
          width: 288,
          testId: 'agy-qt-speed-popover',
          trigger: h('button', {
            type: 'button', className: 'agy-qt-trigger', 'data-compact': compact ? 'true' : undefined,
            'data-testid': 'agy-qt-speed-trigger',
            'aria-label': ui('会话速度统计', 'Session telemetry'),
            style: { color: speedColor }
          },
            h(SpeedDialIcon, { tps: liveSpeed }),
            !compact && liveSpeed != null && h('span', { className: 'agy-qt-lbl' }, fmtTps(liveSpeed))
          )
        }, h(SpeedDetails, { data })),

        showQuota && (() => {
          const isDual = quotaItems.length > 1;
          if (isDual) {
            const fiveH = quotaItems.find(i => i.window === '5h') || quotaItems[0];
            const weekly = quotaItems.find(i => i.window === 'weekly') || quotaItems[1];
            const p5 = Math.round(fiveH.fraction * 100);
            const pw = Math.round(weekly.fraction * 100);
            const c5 = quotaColor(p5);
            const cwColor = quotaColor(pw);
            return h(QtPopover, {
              width: 272,
              testId: 'agy-qt-quota-popover',
              trigger: h('button', {
                type: 'button', className: 'agy-qt-trigger', 'data-compact': compact ? 'true' : undefined,
                'data-testid': 'agy-qt-quota-trigger',
                'aria-label': `${ui('5 小时额度', '5h quota')} ${p5}%, ${ui('周额度', 'Weekly quota')} ${pw}%`
              },
                h(DualQuotaRingIcon, { outerPercent: p5, innerPercent: pw, outerColor: c5, innerColor: cwColor, muted }),
                !compact && h('span', { className: 'agy-qt-lbl', style: { display: 'inline-flex', alignItems: 'center', gap: 3 } },
                  h('span', { style: c5 ? { color: c5 } : undefined }, `${p5}%`),
                  h('span', { style: { opacity: 0.45 } }, '/'),
                  h('span', { style: cwColor ? { color: cwColor } : undefined }, `${pw}%`)
                )
              )
            }, h(ComposerQuotaDetails, { modelLabel }));
          }
          const item = quotaItems[0];
          const pct = Math.round(item.fraction * 100);
          const col = quotaColor(pct);
          return h(QtPopover, {
            width: 272,
            testId: 'agy-qt-quota-popover',
            trigger: h('button', {
              type: 'button', className: 'agy-qt-trigger', 'data-compact': compact ? 'true' : undefined,
              'data-testid': 'agy-qt-quota-trigger',
              'aria-label': `${ui('剩余额度', 'Remaining quota')} ${pct}%`,
              style: { color: col }
            },
              h(QuotaRingIcon, { percent: pct }),
              !compact && h('span', { className: 'agy-qt-lbl' }, `${pct}%`)
            )
          }, h(ComposerQuotaDetails, { modelLabel }));
        })()
      );
    }

    // ---- Feature: Composer Quota Halo ----
    function ComposerQuotaHalo({ frame, modelLabel }) {
      useRevision();
      const gradId = R.useId ? `agy-qt-halo-${R.useId().replace(/[^a-zA-Z0-9_-]/g, '')}` : 'agy-qt-halo-grad';
      const [box, setBox] = R.useState({ w: 0, h: 0, r: 20 });

      R.useEffect(() => {
        if (!frame) return;
        const measure = () => {
          const rect = frame.getBoundingClientRect?.();
          if (!frame.isConnected || !rect || rect.width < 20 || rect.height < 20) {
            setBox(prev => (prev.w === 0 && prev.h === 0 ? prev : { w: 0, h: 0, r: 20 }));
            return;
          }
          const radius = parseFloat(getComputedStyle(frame).borderRadius) || 20;
          setBox(prev => (Math.abs(prev.w - rect.width) < 0.5 && Math.abs(prev.h - rect.height) < 0.5 && Math.abs(prev.r - radius) < 0.5)
            ? prev
            : { w: rect.width, h: rect.height, r: radius });
        };
        measure();
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(measure);
          ro.observe(frame);
          return () => ro.disconnect();
        }
      }, [frame]);

      if (!options.composerQuotaHalo || box.w < 20 || box.h < 20) return null;
      const quotaInfo = QH.resolveComposerQuota(quotaGroups, modelLabel, options.composerQuotaHaloWindow);
      if (!quotaInfo) return null;
      const pct = Math.max(0, Math.min(100, quotaInfo.fraction * 100));
      const tone = pct < 20 ? 'critical' : pct < 50 ? 'warning' : 'ok';
      const pad = 5;
      const inset = 0.5;
      const w = box.w;
      const hPx = box.h;
      const r = Math.max(4, Math.min(box.r, (w - inset * 2) / 2, (hPx - inset * 2) / 2));
      const left = pad + inset;
      const top = pad + inset;
      const right = pad + w - inset;
      const bottom = pad + hPx - inset;
      const openPath = `M ${left + r} ${top} H ${right - r} A ${r} ${r} 0 0 1 ${right} ${top + r} V ${bottom - r} A ${r} ${r} 0 0 1 ${right - r} ${bottom} H ${left + r} A ${r} ${r} 0 0 1 ${left} ${bottom - r} V ${top + r} A ${r} ${r} 0 0 1 ${left + r} ${top}`;
      const closedPath = `${openPath} Z`;
      const full = pct >= 99.8;
      const empty = pct <= 0.4;
      const d = full || empty ? closedPath : openPath;
      const isMono = options.composerQuotaHaloTone === 'monochrome';
      const stops = tone === 'critical'
        ? ['#DC2626', '#EF4444', '#F87171']
        : tone === 'warning'
          ? ['#D97706', '#F59E0B', '#FBBF24']
          : ['#0D9488', '#10B981', '#34D399'];
      const glowStroke = isMono ? 'color-mix(in srgb, var(--foreground) 22%, transparent)' : `url(#${gradId})`;
      const arcStroke = isMono ? 'color-mix(in srgb, var(--foreground) 40%, transparent)' : `url(#${gradId})`;
      const dash = full ? undefined : empty ? '0.01 100' : `${pct.toFixed(2)} 100`;
      const dashOffset = full || empty ? undefined : -(100 - pct);

      return h('svg', {
        className: 'agy-qt-halo-svg',
        'data-testid': 'agy-qt-composer-quota-halo',
        'data-percent': String(Math.round(pct)),
        viewBox: `0 0 ${(w + pad * 2).toFixed(1)} ${(hPx + pad * 2).toFixed(1)}`,
        preserveAspectRatio: 'none',
        fill: 'none',
        'aria-hidden': true
      },
        !isMono && h('defs', null,
          h('linearGradient', { id: gradId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
            h('stop', { offset: '0%', stopColor: stops[0] }),
            h('stop', { offset: '55%', stopColor: stops[1] }),
            h('stop', { offset: '100%', stopColor: stops[2] })
          )
        ),
        !full && h('path', { className: 'agy-qt-halo-track', d: closedPath, strokeWidth: 1.65 }),
        !empty && h('path', { className: 'agy-qt-halo-glow', d, pathLength: 100, stroke: glowStroke, strokeWidth: 4, strokeLinecap: 'round', strokeDasharray: dash, strokeDashoffset: dashOffset }),
        h('path', { className: 'agy-qt-halo-stroke', d, pathLength: 100, stroke: arcStroke, strokeWidth: 1.65, strokeLinecap: 'round', strokeDasharray: empty ? '4 4' : dash, strokeDashoffset: dashOffset })
      );
    }

    // ---- Feature: Overview Panel Quota Card ----
    function OverviewQuotaCard() {
      useRevision();
      const [open, setOpen] = R.useState(true);
      if (!options.overviewQuota || !quotaGroups.length) return null;
      const now = Date.now();
      const lang = options.language || 'zh-CN';
      const rows = quotaGroups.map((group, idx) => {
        const metaInfo = QH.quotaGroupMeta(group, idx);
        if (options.hideClaudeQuota && metaInfo.key === 'claude') return null;
        const buckets = (Array.isArray(group?.buckets) ? group.buckets : [])
          .filter(b => b && b.disabled !== true)
          .map(b => {
            const frac = QH.readBucketFraction(b);
            if (frac == null) return null;
            const pct = Math.round(frac * 100);
            const win = QH.readBucketWindow(b);
            const resetMs = QH.readBucketResetMs(b, frac);
            const tone = pct < 10 ? 'critical' : pct < 25 ? 'warning' : 'ok';
            return { id: b.bucketId || `${idx}-${win}`, win, pct, resetMs, tone };
          })
          .filter(Boolean);
        const ordered = [...buckets.filter(b => b.win === '5h'), ...buckets.filter(b => b.win === 'weekly')];
        return ordered.length ? { key: group.displayName || idx, label: metaInfo.compactName, ordered } : null;
      }).filter(Boolean);
      if (!rows.length) return null;

      const allBuckets = rows.flatMap(r => r.ordered);
      const minPct = Math.min(...allBuckets.map(b => b.pct));

      return h('div', { className: 'agy-qt-ov-card', 'data-testid': 'agy-qt-overview-quota' },
        h('div', { style: { display: 'flex', alignItems: 'center', paddingRight: 6 } },
          h('button', { type: 'button', className: 'agy-qt-ov-head', onClick: () => setOpen(v => !v) },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
              h(Chevron, { open }),
              ui('当前额度', 'Quota')
            ),
            h('span', { className: 'agy-qt-muted', style: { fontSize: 11, fontWeight: 500 } }, open ? String(rows.length) : `${minPct}%`)
          ),
          h('button', {
            type: 'button', className: 'agy-qt-icon-btn', disabled: quotaRefreshing,
            'aria-label': ui('刷新额度', 'Refresh quota'),
            'data-qt-tip': ui('刷新额度', 'Refresh quota'),
            onClick: e => { e.stopPropagation(); void refreshQuota(true); }
          }, h(RefreshIcon, { spinning: quotaRefreshing, size: 12 }))
        ),
        open && h('div', { className: 'agy-qt-ov-body' },
          ...rows.map(row => h('div', { key: row.key, className: 'agy-qt-ov-row' },
            h('span', { style: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.label),
            h('span', { className: 'agy-qt-ov-pills' },
              ...row.ordered.map(b => {
                const winLbl = b.win === 'weekly' ? ui('周', '7d') : '5h';
                const reset = QH.formatCompactCountdown(b.resetMs, now, lang);
                return h('span', {
                  key: b.id, className: 'agy-qt-qpill', 'data-tone': b.tone,
                  'data-qt-tip': reset ? `${winLbl} ${b.pct}% (${reset})` : `${winLbl} ${b.pct}%`,
                  'data-qt-tip-place': 'left'
                },
                  h('span', { className: 'agy-qt-muted', style: { fontSize: 10.5 } }, winLbl),
                  h('span', null, `${b.pct}%`),
                  h('span', { className: 'agy-qt-qpill-bar', style: { width: `${b.pct}%` } })
                );
              })
            )
          ))
        )
      );
    }

    // ---- Feature: Lazy Tool Details Drawer ----
    function localizeToolGroupLabel(groupKey, fallbackLabel) {
      switch (groupKey) {
        case 'commands': return ui('命令', 'Commands');
        case 'reads': return ui('文件读取', 'File Reads');
        case 'edits': return ui('文件修改', 'File Edits');
        case 'searches': return ui('搜索', 'Searches');
        case 'other': return ui('工具调用', 'Tool Calls');
        default: return fallbackLabel || ui('工具调用', 'Tool Calls');
      }
    }

    function ToolDetailsPanel({ conversationId, turn, loadRequested }) {
      useRevision();
      const cacheKey = `${conversationId}:${turn.stepIndexStart}:${turn.toolCallCount || 0}:${turn.stepIndexEnd ?? ''}`;
      const [stateObj, setStateObj] = R.useState(() => ({
        loading: false,
        error: '',
        groups: toolDetailsCache.get(cacheKey) || null,
        retry: 0
      }));

      R.useEffect(() => {
        if (!loadRequested) return;
        if (toolDetailsCache.has(cacheKey)) {
          setStateObj(prev => ({ ...prev, loading: false, error: '', groups: toolDetailsCache.get(cacheKey) }));
          return;
        }
        let cancelled = false;
        setStateObj(prev => ({ ...prev, loading: true, error: '' }));
        fetchTurnToolDetails(conversationId, turn.stepIndexStart, cacheKey)
          .then(groups => {
            if (!cancelled) setStateObj(prev => ({ ...prev, loading: false, error: '', groups }));
          })
          .catch(err => {
            if (!cancelled) setStateObj(prev => ({ ...prev, loading: false, error: err?.message || 'Load failed' }));
          });
        return () => { cancelled = true; };
      }, [loadRequested, cacheKey, stateObj.retry]);

      if (!loadRequested && !stateObj.groups) return null;
      if (stateObj.loading && !stateObj.groups) {
        return h('div', { className: 'agy-qt-muted', style: { padding: '4px 6px', fontSize: 11.5 } }, ui('正在加载工具详情…', 'Loading tool details…'));
      }
      if (stateObj.error && !stateObj.groups) {
        return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', fontSize: 11.5 } },
          h('span', { className: 'agy-qt-muted' }, stateObj.error),
          h('button', {
            type: 'button', className: 'agy-qt-tool-btn',
            onClick: () => setStateObj(prev => ({ ...prev, retry: prev.retry + 1 }))
          }, ui('重试', 'Retry'))
        );
      }
      const groups = stateObj.groups || [];
      if (!groups.length) {
        return h('div', { className: 'agy-qt-muted', style: { padding: '4px 6px', fontSize: 11.5 } }, ui('暂无工具调用记录', 'No tool calls recorded'));
      }
      return h('div', { className: 'agy-qt-tool-drawer', 'data-testid': 'agy-qt-tool-details' },
        ...groups.map(group => h(Disclosure, {
          key: group.groupKey,
          label: `${localizeToolGroupLabel(group.groupKey, group.groupLabel)} (${group.items.length})`,
          defaultOpen: true
        },
          ...group.items.map(item => h(Disclosure, {
            key: item.id,
            label: h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.itemLabel),
              item.durationMs != null && h('span', { className: 'agy-qt-muted', style: { fontSize: 10.5 } }, fmtDuration(item.durationMs))
            )
          },
            h('pre', { className: 'agy-qt-pre' }, item.detailTitle),
            item.outputPreview && h('pre', { className: 'agy-qt-pre' }, item.outputPreview)
          ))
        ))
      );
    }

    // ---- Feature: Turn Timing Header + Tool Details ----
    function TurnCompletion({ conversationId, turn }) {
      useRevision();
      const [requested, setRequested] = R.useState(false);
      const hasTools = Boolean(options.toolDetails && (turn.toolCallCount || 0) > 0);
      const tip = fmtCompleted(turn.completedAtIso);
      const label = `${ui('用时', 'Worked for')} ${fmtDuration(turn.durationMs)}`;
      if (!hasTools) {
        return h('span', {
          className: 'agy-qt-muted',
          style: { display: 'inline-flex', alignItems: 'center', fontSize: 12, padding: '2px 4px', fontVariantNumeric: 'tabular-nums' },
          'data-qt-tip': tip || undefined,
          'data-testid': 'agy-qt-completion-time'
        }, label);
      }
      return h(Disclosure, {
        label: h('span', { 'data-qt-tip': tip || undefined, style: { fontVariantNumeric: 'tabular-nums' } },
          `${label} · ${turn.toolCallCount} ${ui('次工具', turn.toolCallCount === 1 ? 'tool' : 'tools')}`
        ),
        onOpen: () => setRequested(true)
      }, h(ToolDetailsPanel, { conversationId, turn, loadRequested: requested }));
    }

    // ---- Feature: Turn Meta Strip (+ Optional Inline Tool Details Toggle) ----
    function TurnMeta({ conversationId, turn, showMeta, showToolToggle }) {
      useRevision();
      const [toolsOpen, setToolsOpen] = R.useState(false);
      if (!turn) return null;
      const compact = turn.isCompactionTurn === true;
      const totalTokens = (turn.totalInputTokens || 0) + (turn.outputTokens || 0);
      const hasIo = totalTokens > 0;
      const subCost = turn.subagentCostUsd != null && turn.subagentCostUsd > 0 ? turn.subagentCostUsd : null;
      const hasCost = Boolean(options.showCost && (turn.costUsd != null || subCost != null || turn.cumulativeCostUsd != null));
      const renderMeta = Boolean(showMeta && (compact || turn.shortModel || hasIo || turn.cacheHitPercent != null || hasCost));
      const hasTools = Boolean(showToolToggle && options.toolDetails && (turn.toolCallCount || 0) > 0);
      if (!renderMeta && !hasTools) return null;

      let costLabel = '';
      if (renderMeta && hasCost) {
        const cum = turn.cumulativeCostUsd;
        if (subCost != null) {
          if (turn.costUsd != null) {
            costLabel = `~${fmtCost(turn.costUsd)} + ${ui('子', 'sub')} ${fmtCost(subCost)}${cum != null ? ` (${ui('累计', 'Total')} ${fmtCost(cum)})` : ''}`;
          } else if (cum != null && cum > subCost + 1e-6) {
            costLabel = `${ui('子', 'sub')} ~${fmtCost(subCost)} (${ui('累计', 'Total')} ${fmtCost(cum)})`;
          } else {
            costLabel = `${ui('子', 'sub')} ~${fmtCost(subCost)}`;
          }
        } else if (turn.costUsd != null && cum != null && cum > turn.costUsd + 1e-6) {
          costLabel = `~${fmtCost(turn.costUsd)} (${ui('累计', 'Total')} ${fmtCost(cum)})`;
        } else if (turn.costUsd != null) {
          costLabel = `~${fmtCost(turn.costUsd)}`;
        } else if (cum != null) {
          costLabel = `${ui('累计', 'Total')} ${fmtCost(cum)}`;
        }
      }

      const tipLines = [];
      if (renderMeta) {
        if (compact) tipLines.push(ui('上下文压缩', 'Context compaction'));
        if (turn.modelName) tipLines.push(`${ui('模型', 'Model')}: ${turn.models?.length ? turn.models.join(' → ') : turn.modelName}`);
        if (turn.latestResponseModel) tipLines.push(`${ui('实际返回', 'Actual')}: ${turn.latestResponseModel}`);
        if (hasIo) tipLines.push(`${ui('总消耗', 'Total Tokens')}: ${fmtTokens(totalTokens)}`);
        if (turn.totalInputTokens > 0) tipLines.push(`${ui('总输入', 'Total In')}: ${fmtTokens(turn.totalInputTokens)} (${ui('新增', 'New')} ${fmtTokens(turn.newInputTokens)} / ${ui('缓存', 'Cached')} ${fmtTokens(turn.cacheReadTokens)})`);
        if (turn.cacheHitPercent != null) tipLines.push(`${ui('缓存命中', 'Cache Hit')}: ${turn.cacheHitPercent}%`);
        if (turn.outputTokens > 0) tipLines.push(`${ui('输出', 'Output')}: ${fmtTokens(turn.outputTokens)}`);
        if (turn.thinkingTokens > 0) tipLines.push(`${ui('思考', 'Thinking')}: ${fmtTokens(turn.thinkingTokens)}`);
        if (turn.tps != null) tipLines.push(`${ui('速度', 'Speed')}: ${turn.tps} tok/s`);
        if (turn.subagentTokens > 0) {
          tipLines.push(`${ui('本轮子代理消耗', 'Subagent Tokens')}: ${fmtTokens(turn.subagentTokens)}${turn.subagentRequestCount ? ` (${turn.subagentCount ? `${turn.subagentCount} ${ui('个子代理', turn.subagentCount === 1 ? 'subagent' : 'subagents')} · ` : ''}${turn.subagentRequestCount} ${ui('次请求', 'reqs')})` : ''}`);
        }
        if (hasCost) {
          if (subCost != null) {
            if (turn.costUsd != null) tipLines.push(`${ui('本轮主对话费用', 'Main Turn Cost')}: ${fmtCost(turn.costUsd)}`);
            tipLines.push(`${ui('本轮子代理费用', 'Subagent Turn Cost')}: ${fmtCost(subCost)}`);
            if (turn.costUsd != null) tipLines.push(`${ui('本轮合计费用', 'Turn Total Cost')}: ${fmtCost(turn.costUsd + subCost)}`);
          } else if (turn.costUsd != null) {
            tipLines.push(`${ui('本轮估算费用', 'Est. Turn Cost')}: ${fmtCost(turn.costUsd)}`);
          }
          if (turn.cumulativeCostUsd != null) {
            const cumSub = turn.cumulativeSubagentCostUsd;
            tipLines.push(cumSub > 0
              ? `${ui('本对话累计费用', 'Session Total Cost')}: ${fmtCost(turn.cumulativeCostUsd)} (${ui('主', 'Main')} ${turn.cumulativeMainCostUsd != null ? fmtCost(turn.cumulativeMainCostUsd) : '-'} + ${ui('子', 'Sub')} ${fmtCost(cumSub)})`
              : `${ui('本对话累计费用', 'Session Total Cost')}: ${fmtCost(turn.cumulativeCostUsd)}`);
          }
          const turnSavings = (turn.cacheSavingsUsd || 0) + (turn.subagentCacheSavingsUsd || 0);
          if (turnSavings > 0) {
            tipLines.push(turn.subagentCacheSavingsUsd > 0
              ? `${ui('本轮缓存节省', 'Cache Savings')}: ${fmtCost(turnSavings)} (${ui('主', 'Main')} ${fmtCost(turn.cacheSavingsUsd || 0)} + ${ui('子', 'Sub')} ${fmtCost(turn.subagentCacheSavingsUsd)})`
              : `${ui('本轮缓存节省', 'Cache Savings')}: ${fmtCost(turn.cacheSavingsUsd)}`);
          }
        }
        if (turn.durationMs != null) tipLines.push(`${ui('耗时', 'Duration')}: ${fmtDuration(turn.durationMs)}`);
        if (turn.completedAtIso) tipLines.push(fmtCompleted(turn.completedAtIso));
      }

      return h('div', { style: { display: 'inline-flex', flexDirection: 'column', maxWidth: '100%' } },
        h('span', { className: 'agy-qt-turn-meta', 'data-testid': 'agy-qt-turn-meta', 'data-qt-tip': tipLines.join('\n') || undefined },
          renderMeta && compact && h('span', { style: { fontWeight: 600 } }, ui('压缩', 'Compact')),
          renderMeta && turn.shortModel && h('span', { className: 'agy-qt-badge' },
            turn.shortModel,
            turn.routingKind === 'variant' && turn.routingBadge && h('span', { style: { marginLeft: 4, opacity: 0.72, fontFamily: 'monospace', fontSize: 10 } }, turn.routingBadge)
          ),
          renderMeta && turn.routingKind === 'mismatch' && h('span', {
            className: 'agy-qt-badge',
            style: { color: 'var(--warning, #d97706)', border: '1px solid color-mix(in srgb, var(--warning, #d97706) 40%, transparent)' }
          }, ui('异族返回', 'Cross-family')),
          renderMeta && turn.cacheHitPercent != null && h('span', null, `${ui('缓存', 'Cache')} ${turn.cacheHitPercent}%`),
          renderMeta && hasIo && h('span', null, `${ui('消耗', 'Total')} ${fmtTokens(totalTokens)}`),
          renderMeta && turn.tps != null && h('span', null, `${turn.tps} tok/s`),
          renderMeta && costLabel && h('span', { 'data-testid': 'agy-qt-turn-cost' }, costLabel),
          hasTools && h('button', {
            type: 'button',
            className: 'agy-qt-tool-btn',
            'data-testid': 'agy-qt-inline-tools-toggle',
            onClick: e => { e.stopPropagation(); setToolsOpen(v => !v); }
          }, h(Chevron, { open: toolsOpen, size: 10 }), `${turn.toolCallCount} ${ui('工具', 'tools')}`)
        ),
        toolsOpen && hasTools && h(ToolDetailsPanel, { conversationId, turn, loadRequested: true })
      );
    }

    // ---- DOM Mounting Engine ----
    const roots = new Map();
    const haloKeyMap = new WeakMap();
    const changedWorkedLabels = new Map();

    function renderRoot(key, parent, before, source, elementFn, kind, sig) {
      let entry = roots.get(key);
      let created = false;
      if (!entry || !entry.mount.isConnected) {
        if (entry) { try { entry.root.unmount(); } catch {} entry.mount.remove(); }
        const mountEl = document.createElement(kind === 'overview-quota' || kind === 'completion' ? 'div' : 'span');
        mountEl.dataset.agyQtRoot = kind;
        if (kind === 'quota-halo') mountEl.className = 'agy-qt-halo-root';
        else if (kind === 'overview-quota' || kind === 'completion') mountEl.style.display = 'block';
        else mountEl.style.display = 'inline-flex';
        parent.insertBefore(mountEl, before || null);
        entry = { root: createRoot(mountEl), mount: mountEl, parent, source, kind, sig: undefined };
        roots.set(key, entry);
        created = true;
      } else if (entry.parent !== parent) {
        parent.insertBefore(entry.mount, before || null);
        entry.parent = parent;
      }
      if (!created && sig !== undefined && entry.sig === sig) return;
      entry.sig = sig;
      entry.root.render(elementFn());
    }

    function unmountKey(key) {
      const entry = roots.get(key);
      if (!entry) return;
      try { entry.root.unmount(); } catch {}
      entry.mount.remove();
      roots.delete(key);
    }

    function restoreWorkedLabels() {
      for (const [labelEl, rec] of changedWorkedLabels) {
        if (labelEl.isConnected && labelEl.textContent === rec.rendered) {
          labelEl.textContent = rec.origText;
        }
        if (rec.trigger?.isConnected && rec.trigger.getAttribute('data-qt-tip') === rec.tip) {
          rec.trigger.removeAttribute('data-qt-tip');
        }
      }
      changedWorkedLabels.clear();
    }

    const WORKED_RE = /^(?:Worked for\b|用时(?:\s|$)|用時(?:\s|$))/;
    const UPDATES_RE = /(?:[·•\-]\s*)?(\d+)\s+(?:updates?\b|条进度|條進度)/i;

    function getTurnScope(response) {
      let scope = response.closest?.('[data-turn-content]') || null;
      if (!scope) {
        for (let p = response.parentElement; p && p !== document.body && p.querySelectorAll?.('[data-testid="agent-response"]').length === 1; p = p.parentElement) {
          scope = p;
          if (p.querySelector?.('button[aria-label="Copy"],button[aria-label="复制"],button[aria-label="答得好"],button[aria-label="Good response"]')) break;
        }
      }
      return scope || response.parentElement || response;
    }

    function findActionRow(response) {
      const scope = getTurnScope(response);
      const buttons = [...(scope.querySelectorAll('button,[role="button"]') || [])].filter(b => {
        if (b.closest('[data-agy-qt-root],[data-markdown-root],[data-testid="user-input-step"],.surface-composer-card')) return false;
        const owner = b.closest('[data-testid="agent-response"]');
        return !owner || owner === response;
      });
      const rankBtn = b => {
        const vals = [b.getAttribute('aria-label'), b.getAttribute('data-agy-original-aria-label'), b.getAttribute('title')].map(v => String(v || '').trim());
        for (const s of vals) {
          if (/^(?:Bad response|Good response|答得好|答得不好|有帮助|无帮助|有幫助|無幫助)$/i.test(s)) return 2;
        }
        for (const s of vals) {
          if (/^(?:Copy|复制|複製)$/i.test(s)) return 1;
        }
        return 0;
      };
      let best = null;
      let bestRank = 0;
      for (const b of buttons) {
        const r = rankBtn(b);
        if (r >= bestRank && r > 0) {
          best = b;
          bestRank = r;
        }
      }
      if (!best) return null;
      let row = best.parentElement;
      const countNativeBtns = el => [...(el?.querySelectorAll('button,[role="button"]') || [])].filter(b => !b.closest('[data-agy-qt-root]')).length;
      for (let i = 0; i < 3 && row?.parentElement && countNativeBtns(row) === 1; i++) {
        const outer = row.parentElement;
        if (outer === scope || outer === document.body || outer.querySelector('[data-testid="agent-response"]')) break;
        if (countNativeBtns(outer) >= 2) { row = outer; break; }
        row = outer;
      }
      return row;
    }

    function resolveOverviewContentHost(panel) {
      if (!panel) return null;
      const customize = '[data-testid="overview-panel-customize-trigger"]';
      const rowSel = '[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"]';
      const handleSel = '[role="separator"], [data-testid*="sash"], [data-testid*="resize-handle"], [data-testid*="drag-handle"]';
      const trigger = panel.querySelector?.(customize);
      const rows = [...(panel.querySelectorAll?.(rowSel) || [])];
      const isNativeScroll = node =>
        !(trigger && node.contains?.(trigger)) &&
        !node.querySelector?.(handleSel) &&
        (/^(auto|scroll|overlay)$/.test(getComputedStyle(node)?.overflowY || '') ||
          /(?:^|\s)overflow(?:-y)?-(?:auto|scroll)(?:\s|$)/.test(String(node.className || '')));

      if (rows.length) {
        for (let node = rows[0].parentElement; node && node !== panel; node = node.parentElement) {
          if (rows.every(item => node.contains?.(item)) && isNativeScroll(node)) return node;
        }
      }
      const findBody = node => {
        if (!node || node.matches?.(handleSel) || node.dataset?.agyQtRoot || node === trigger) return null;
        if (isNativeScroll(node)) return node;
        for (const child of node.children || []) {
          const found = findBody(child);
          if (found) return found;
        }
        return null;
      };
      for (const child of panel.children || []) {
        const found = findBody(child);
        if (found) return found;
      }
      return panel;
    }

    let lastConvId = '';
    function mount() {
      if (disposed) return;

      // Prune disconnected or disabled roots
      for (const [key, entry] of roots) {
        const disabledKind =
          !options.enabled ||
          (entry.kind === 'composer-ring' && !options.contextRing && !options.speedStats && !options.composerQuota) ||
          (entry.kind === 'quota-halo' && !options.composerQuotaHalo) ||
          (entry.kind === 'overview-quota' && !options.overviewQuota) ||
          (entry.kind === 'completion' && !options.timing) ||
          (entry.kind === 'turn-meta' && !options.turnMeta && !options.toolDetails);
        if (disabledKind || !entry.mount.isConnected || !entry.source.isConnected) {
          unmountKey(key);
        }
      }

      if (!options.enabled) {
        restoreWorkedLabels();
        return;
      }

      if (!options.timing) {
        restoreWorkedLabels();
      }

      getReduxStore();
      syncQuotaFromStore();

      const cid = currentConvId();
      if (cid !== lastConvId) {
        lastConvId = cid;
        if (cid) void fetchSessionState(cid);
      }
      const cached = cid ? sessionCache.get(cid) : null;
      const data = cached?.data || null;

      // 1. Composer Indicators (Context Ring, Speed Stats, Composer Quota) + Halo
      const wantRing = Boolean(options.contextRing || options.speedStats || options.composerQuota);
      const wantHalo = Boolean(options.composerQuotaHalo);
      if (wantRing || wantHalo) {
        for (const modelEl of document.querySelectorAll('[data-testid="model-selector-trigger"]')) {
          const card = modelEl.closest('.surface-composer-card');
          if (!card) continue;
          const label = (modelEl.textContent || '').trim();
          if (wantRing) {
            let anchor = modelEl;
            while (anchor.parentElement && getComputedStyle(anchor.parentElement).display !== 'flex') {
              anchor = anchor.parentElement;
            }
            if (anchor.parentElement) {
              const sig = `${cid}|${cached?.sig || ''}|${label}|${quotaFetchedAt}|${options.contextRing}|${options.speedStats}|${options.composerQuota}|${options.composerQuotaWindow}|${options.composerIndicatorTone}|${options.composerIndicatorCompact}|${options.showCost}|${options.currency}|${options.language}|${options.tokenUnit}`;
              renderRoot(modelEl, anchor.parentElement, anchor.nextSibling, modelEl,
                () => h(ComposerIndicators, { data, modelLabel: label }), 'composer-ring', sig);
            }
          }
          if (wantHalo) {
            let haloKey = haloKeyMap.get(card);
            if (!haloKey) { haloKey = Symbol('halo'); haloKeyMap.set(card, haloKey); }
            const haloSig = `${label}|${quotaFetchedAt}|${options.composerQuotaHalo}|${options.composerQuotaHaloWindow}|${options.composerQuotaHaloTone}`;
            renderRoot(haloKey, card, card.firstChild, card,
              () => h(ComposerQuotaHalo, { frame: card, modelLabel: label }), 'quota-halo', haloSig);
          }
        }
      }

      // 2. Overview Panel Quota (mounted inside Overview's native scrollable body host)
      const overviewPanel = document.querySelector('[data-testid="overview-panel"]');
      const overviewHost = overviewPanel ? resolveOverviewContentHost(overviewPanel) : null;
      if (overviewPanel && overviewHost && options.overviewQuota && quotaGroups.length) {
        const ovSig = `${quotaFetchedAt}|${options.overviewQuota}|${options.hideClaudeQuota}|${options.language}`;
        renderRoot('overview-quota', overviewHost, null, overviewPanel, () => h(OverviewQuotaCard), 'overview-quota', ovSig);
      } else {
        unmountKey('overview-quota');
      }

      // 3. Turn Timing, Turn Meta & Lazy Tool Details
      if (data && (options.timing || options.turnMeta || options.toolDetails)) {
        for (const response of document.querySelectorAll('[data-testid="agent-response"]')) {
          if (!response.isConnected) continue;
          const turn = findTurnForResponse(response, data);
          if (!turn || turn.status === 'running') continue;

          const nativeWorked = response.querySelector('[data-testid="worked-for-collapsible"],[data-testid="progress-updates-collapsible"]') ||
            [...response.querySelectorAll('button,[role="button"]')].find(b =>
              !b.closest('[data-agy-qt-root],[data-markdown-root]') && WORKED_RE.test(String(b.textContent || '').trim())
            );

          if (options.timing && turn.durationMs != null) {
            const tip = fmtCompleted(turn.completedAtIso);
            if (nativeWorked) {
              const span = [...nativeWorked.querySelectorAll('span')].find(s => WORKED_RE.test(String(s.textContent || '').trim()));
              if (span) {
                if (!changedWorkedLabels.has(span)) {
                  changedWorkedLabels.set(span, { origText: span.textContent, trigger: nativeWorked, rendered: '', tip: '' });
                }
                const rec = changedWorkedLabels.get(span);
                const updMatch = String(rec.origText || '').match(UPDATES_RE);
                const suffix = updMatch ? ` · ${updMatch[1]} ${ui('条进度', updMatch[1] === '1' ? 'update' : 'updates')}` : '';
                const rendered = `${ui('用时', 'Worked for')} ${fmtDuration(turn.durationMs)}${suffix}`;
                rec.rendered = rendered;
                rec.tip = tip;
                if (span.textContent !== rendered) span.textContent = rendered;
              }
              if (tip) nativeWorked.setAttribute('data-qt-tip', tip);
              unmountKey(response);
            } else {
              const compSig = `${cid}|${turn.turnNumber}|${turn.durationMs}|${turn.completedAtIso}|${turn.toolCallCount}|${options.toolDetails}|${options.language}`;
              renderRoot(response, response, response.firstChild, response,
                () => h(TurnCompletion, { conversationId: cid, turn }), 'completion', compSig);
            }
          }

          const showInlineToolToggle = Boolean(options.toolDetails && (nativeWorked || !options.timing) && (turn.toolCallCount || 0) > 0);
          const metaKey = `meta:${cid}:${turn.turnNumber}`;
          if (options.turnMeta || showInlineToolToggle) {
            const actionRow = findActionRow(response);
            if (actionRow) {
              const metaSig = `${cid}|${turn.turnNumber}|${turn.totalInputTokens}|${turn.outputTokens}|${turn.cacheHitPercent}|${turn.tps}|${turn.costUsd}|${turn.subagentCostUsd}|${turn.subagentTokens}|${turn.subagentRequestCount}|${turn.subagentCount}|${turn.subagentCacheSavingsUsd}|${turn.cumulativeCostUsd}|${turn.cumulativeSubagentCostUsd}|${turn.toolCallCount}|${showInlineToolToggle}|${options.turnMeta}|${options.showCost}|${options.currency}|${options.toolDetails}|${options.language}|${options.tokenUnit}`;
              renderRoot(metaKey, actionRow, null, response,
                () => h(TurnMeta, { conversationId: cid, turn, showMeta: Boolean(options.turnMeta), showToolToggle: showInlineToolToggle }), 'turn-meta', metaSig);
            }
          } else {
            unmountKey(metaKey);
          }
        }
      }
    }

    // ---- Debounced MutationObserver + Periodic Sync ----
    let mountTimer = null;
    function scheduleMount(delayMs = 50) {
      if (disposed || mountTimer) return;
      mountTimer = setTimeout(() => {
        mountTimer = null;
        if (!disposed) mount();
      }, delayMs);
    }

    const observer = new MutationObserver(mutations => {
      for (const m of mutations) {
        const el = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
        if (el?.closest?.('[data-agy-qt-root]') || el === tipEl) continue;
        scheduleMount(60);
        return;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    const onVisibility = () => {
      if (!document.hidden && !disposed) {
        const cid = currentConvId();
        if (cid) void fetchSessionState(cid);
        if (Date.now() - quotaFetchedAt > 120_000) void refreshQuota(false);
        scheduleMount(20);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    const pollTimer = setInterval(() => {
      if (disposed || document.hidden || !options.enabled) return;
      const cid = currentConvId();
      if (cid) void fetchSessionState(cid);
    }, 3000);

    const quotaTimer = setInterval(() => {
      if (disposed || document.hidden || !options.enabled) return;
      if (Date.now() - quotaFetchedAt >= 300_000) void refreshQuota(false);
    }, 60_000);

    // Initial fast boot
    mount();
    void refreshQuota(false);
    const initCid = currentConvId();
    if (initCid) void fetchSessionState(initCid, { force: true });

    globalThis.__agyQuotaTelemetry = {
      version,
      bundleHash,
      healthy: true,
      applySettings(next) {
        if (!next || typeof next !== 'object') return;
        options = { ...options, ...next };
        emit();
        scheduleMount(10);
      },
      refreshQuota: () => refreshQuota(true),
      dispose() {
        if (disposed) return;
        disposed = true;
        observer.disconnect();
        clearInterval(pollTimer);
        clearInterval(quotaTimer);
        if (mountTimer) clearTimeout(mountTimer);
        document.removeEventListener('visibilitychange', onVisibility);
        document.removeEventListener('mouseover', onTipOver, true);
        document.removeEventListener('mouseout', onTipOut, true);
        try { unsubStore?.(); } catch {}
        restoreWorkedLabels();
        for (const key of [...roots.keys()]) unmountKey(key);
        tipEl.remove();
        styleEl?.remove();
        for (const p of pendingRpc.values()) { clearTimeout(p.timer); p.reject(new Error('Disposed')); }
        pendingRpc.clear();
        if (globalThis.__agyQuotaTelemetry?.bundleHash === bundleHash) {
          globalThis.__agyQuotaTelemetry.healthy = false;
        }
      }
    };
  }

  boot();
})();
