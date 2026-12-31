import { existsSync, readFileSync, watch } from 'node:fs';
import { get as httpGet } from 'node:http';
import { dirname, basename, join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { shortModelName } from './context.mjs';
import { devToolsPortFile, getAppDataDir } from './paths.mjs';
import {
  compactStateForRenderer,
  conversationTreeFilesStamp,
  getCachedSubagentSummary,
  isValidConversationId,
  parseSessionData,
  parseTurnToolDetails
} from './session-parser.mjs';
import { buildRendererSource, loadRendererAssets } from './renderer-bundle.mjs';

const HOST_BINDING = '__agyQtHost';
const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}|customizations|automations)(?:\/|$)/;
const AUTH_PATH_RE = /^\/(?:onboarding|login|signin|welcome)(?:\/|$)/;

export function isLoopbackUrl(url) {
  if (!url) return false;
  return (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]');
}

export function isHubTarget(target) {
  if (target?.type !== 'page') return false;
  const parsed = URL.parse(target.url || '');
  if (!parsed || !isLoopbackUrl(parsed)) return false;
  return HUB_TITLE_RE.test(target.title || '') ||
    HUB_PATH_RE.test(parsed.pathname) ||
    AUTH_PATH_RE.test(parsed.pathname) ||
    parsed.pathname === '/';
}

export function readDevToolsActivePort(portFilePath) {
  if (!portFilePath || !existsSync(portFilePath)) return null;
  try {
    const lines = readFileSync(portFilePath, 'utf8')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const browserPath = lines[1] && lines[1].startsWith('/') ? lines[1] : '';
    return {
      port,
      browserWsUrl: browserPath ? `ws://127.0.0.1:${port}${browserPath}` : ''
    };
  } catch {
    return null;
  }
}

export function fetchLoopbackJsonDirect(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpGet({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      timeout: timeoutMs
    }, res => {
      if ((res.statusCode || 500) >= 400) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('CDP HTTP timeout')); });
    req.on('error', reject);
  });
}

export function connectCdp(url, { timeoutMs = 4000, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketImpl(url);
    const pending = new Map();
    const listeners = new Set();
    let seq = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch {}
      reject(new Error('CDP connection timeout'));
    }, timeoutMs);

    const rejectAll = reason => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      pending.clear();
    };

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('CDP socket error'));
      }
    });

    socket.addEventListener('close', () => {
      clearTimeout(timer);
      rejectAll('CDP disconnected');
    });

    socket.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id != null) {
        const p = pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        }
      } else {
        for (const fn of listeners) {
          try { fn(msg); } catch {}
        }
      }
    });

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        socket,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        send(method, params = {}, callTimeoutMs = 10000) {
          if (socket.readyState !== 1) return Promise.reject(new Error('CDP disconnected'));
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} timeout`));
            }, callTimeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer: t });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          rejectAll('CDP closed');
          try { socket.close(); } catch {}
        }
      });
    });
  });
}

export function startCdpHost({
  settings,
  portFile = devToolsPortFile(),
  appDataDir = getAppDataDir(),
  dataDir = '',
  onStatus = () => {},
  connect = connectCdp,
  fetchTargets = fetchLoopbackJsonDirect,
  parseSession = parseSessionData,
  parseTools = parseTurnToolDetails
} = {}) {
  const assets = loadRendererAssets();
  const startedAt = Date.now();
  const pageClients = new Map(); // targetId -> { client, origin, wsUrl, scriptId, attachMs }
  const attaching = new Set();
  const sessionCache = new Map(); // convId -> { stamp, payload }
  const quotaStatePath = dataDir ? join(dataDir, 'quota-state.json') : '';
  let quotaState = { groups: [], fetchedAtMs: null };
  if (quotaStatePath && existsSync(quotaStatePath)) {
    try {
      const saved = JSON.parse(readFileSync(quotaStatePath, 'utf8'));
      if (Array.isArray(saved?.groups)) {
        quotaState = {
          groups: saved.groups,
          fetchedAtMs: Number.isFinite(saved.fetchedAtMs) ? saved.fetchedAtMs : null
        };
      }
    } catch {}
  }
  let browserClient = null;
  let browserEndpoint = '';
  let activePort = null;
  let mode = 'idle'; // 'event-driven' | 'poll-fallback' | 'waiting-port'
  let lastError = '';
  let lastAttachMs = null;
  let stopped = false;
  let connecting = false;
  let reconnectPending = false;
  let lastBrowserWsAttemptAt = 0;
  let reconnectTimer = null;
  let healthTimer = null;
  let portWatcher = null;
  let backoffMs = 80;

  const log = msg => {
    try { onStatus(msg); } catch {}
  };

  function getCachedSessionState(conversationId, force = false) {
    if (!isValidConversationId(conversationId)) return null;
    const cached = sessionCache.get(conversationId);
    const stamp = conversationTreeFilesStamp(conversationId, appDataDir, {
      seedSubagentRefs: cached?.payload?.subagentRefs || []
    });
    if (!force && cached && stamp && cached.stamp === stamp) return cached.payload;
    const parsed = parseSession(conversationId, { appDataDir, includeToolDetails: false });
    if (!parsed) return null;
    const compact = compactStateForRenderer(parsed);
    const finalStamp = conversationTreeFilesStamp(conversationId, appDataDir, {
      seedSubagentRefs: compact?.subagentRefs || []
    });
    sessionCache.delete(conversationId);
    if (sessionCache.size >= 24) sessionCache.delete(sessionCache.keys().next().value);
    sessionCache.set(conversationId, { stamp: finalStamp || stamp, payload: compact });
    return compact;
  }

  async function handleRpc(method, params = {}) {
    switch (method) {
      case 'settings.get':
        return { ok: true, settings: settings.get() };
      case 'settings.set': {
        const next = settings.set(params?.patch || params);
        return { ok: true, settings: next };
      }
      case 'session.state': {
        const cid = String(params?.conversationId || '').trim();
        if (!isValidConversationId(cid)) return { ok: false, error: 'invalid conversationId' };
        const data = getCachedSessionState(cid, Boolean(params?.force));
        return { ok: true, data };
      }
      case 'turn.toolDetails': {
        const cid = String(params?.conversationId || '').trim();
        const stepIndexStart = Number(params?.stepIndexStart);
        if (!isValidConversationId(cid) || !Number.isInteger(stepIndexStart) || stepIndexStart < 0) {
          return { ok: false, error: 'invalid parameters' };
        }
        return parseTools(cid, stepIndexStart, { appDataDir });
      }
      case 'subagents.stats': {
        const rawIds = Array.isArray(params?.conversationIds) ? params.conversationIds : [];
        const uniqueIds = [];
        const seen = new Set();
        for (const raw of rawIds) {
          const id = String(raw || '').trim();
          if (!isValidConversationId(id) || seen.has(id)) continue;
          seen.add(id);
          uniqueIds.push(id);
          if (uniqueIds.length >= 48) break;
        }
        const items = {};
        const force = Boolean(params?.force);
        const useIsolatedSubagentCache = parseSession === parseSessionData;
        for (const id of uniqueIds) {
          const data = useIsolatedSubagentCache
            ? getCachedSubagentSummary(id, { appDataDir, force })
            : getCachedSessionState(id, force);
          if (!data) continue;
          items[id] = {
            conversationId: id,
            modelName: data.modelName || 'Unknown',
            shortModel: data.shortModel || shortModelName(data.modelName || ''),
            contextWindow: {
              usedTokens: data.contextWindow?.usedTokens ?? 0,
              maxTokens: data.contextWindow?.maxTokens ?? null,
              usedPercent: data.contextWindow?.usedPercent ?? null,
              compactions: data.contextWindow?.compactions ?? 0,
              compactedPending: Boolean(data.contextWindow?.compactedPending)
            },
            telemetry: {
              totalTokens: data.telemetry?.totalTokens ?? 0,
              requestCount: data.telemetry?.requestCount ?? 0,
              cacheHitPercent: data.telemetry?.cacheHitPercent ?? null,
              tps: data.telemetry?.tps ?? null
            },
            costUsd: data.costUsd ?? null
          };
        }
        return { ok: true, items };
      }
      case 'quota.sync': {
        if (!Array.isArray(params?.groups)) {
          return { ok: false, error: 'invalid quota groups' };
        }
        quotaState = {
          groups: params.groups,
          fetchedAtMs: Number.isFinite(params.fetchedAtMs) ? params.fetchedAtMs : Date.now()
        };
        if (quotaStatePath) {
          try { atomicWriteJson(quotaStatePath, quotaState); } catch {}
        }
        return { ok: true };
      }
      case 'host.ping':
        return { ok: true, version: assets.version, mode, attachMs: lastAttachMs };
      default:
        return { ok: false, error: `Unknown method: ${method}` };
    }
  }

  async function sendHostReply(client, contextId, id, payload) {
    const expression = `globalThis.__agyQtReceive?.(${JSON.stringify(id)}, ${JSON.stringify(payload)})`;
    await client.send('Runtime.evaluate', {
      expression,
      ...(Number.isInteger(contextId) ? { contextId } : {}),
      silent: true
    });
  }

  async function broadcastSettings(nextSettings) {
    const expr = `globalThis.__agyQuotaTelemetry?.applySettings?.(${JSON.stringify(nextSettings)})`;
    const tasks = [];
    for (const entry of pageClients.values()) {
      tasks.push(entry.client.send('Runtime.evaluate', { expression: expr, silent: true }).catch(() => {}));
      // Serialize new-document script replacement per page so rapid toggles never orphan a scriptId.
      entry.scriptQueue = (entry.scriptQueue || Promise.resolve()).then(async () => {
        if (stopped || pageClients.get(entry.targetId) !== entry) return;
        try {
          if (entry.scriptId) {
            await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.scriptId }).catch(() => {});
            entry.scriptId = null;
          }
          const source = buildRendererSource({ origin: entry.origin, settings: nextSettings, assets });
          const installed = await entry.client.send('Page.addScriptToEvaluateOnNewDocument', { source });
          entry.scriptId = installed?.identifier || null;
        } catch {}
      });
      tasks.push(entry.scriptQueue);
    }
    await Promise.allSettled(tasks);
  }

  const unsubSettings = settings.subscribe(next => {
    void broadcastSettings(next);
  });

  async function attachPageTarget(targetId, targetUrl, wsUrl) {
    if (stopped || !targetId || !wsUrl) return;
    const parsedUrl = URL.parse(targetUrl || '');
    if (!parsedUrl || !isLoopbackUrl(parsedUrl)) return;
    const origin = parsedUrl.origin;

    const existing = pageClients.get(targetId);
    if (existing && existing.origin === origin && existing.wsUrl === wsUrl) return;
    if (existing) {
      existing.client.close();
      pageClients.delete(targetId);
    }
    if (attaching.has(targetId)) return;
    attaching.add(targetId);

    const t0 = performance.now();
    try {
      const client = await connect(wsUrl);
      if (stopped) {
        client.close();
        return;
      }

      const entry = { targetId, client, origin, wsUrl, scriptId: null, scriptQueue: Promise.resolve(), attachMs: 0 };
      pageClients.set(targetId, entry);

      client.socket.addEventListener('close', () => {
        if (pageClients.get(targetId) === entry) pageClients.delete(targetId);
      });

      client.onEvent(event => {
        if (event.method !== 'Runtime.bindingCalled' || event.params?.name !== HOST_BINDING) return;
        let req;
        try { req = JSON.parse(event.params.payload); } catch { return; }
        const contextId = event.params.executionContextId;
        void Promise.resolve()
          .then(() => handleRpc(req.method, req.params || req))
          .catch(err => ({ ok: false, error: err?.message || String(err) }))
          .then(reply => sendHostReply(client, contextId, req.id, reply).catch(() => {}));
      });

      await Promise.all([
        client.send('Runtime.enable'),
        client.send('Page.enable'),
        client.send('Runtime.addBinding', { name: HOST_BINDING })
      ]);
      if (stopped) {
        client.close();
        pageClients.delete(targetId);
        return;
      }

      const source = buildRendererSource({ origin, settings: settings.get(), assets });
      const [installed, evalResult] = await Promise.all([
        client.send('Page.addScriptToEvaluateOnNewDocument', { source }),
        client.send('Runtime.evaluate', { expression: source })
      ]);
      if (stopped) {
        client.close();
        pageClients.delete(targetId);
        return;
      }
      if (evalResult?.exceptionDetails) {
        throw new Error(evalResult.exceptionDetails.text || 'Renderer injection exception');
      }
      entry.scriptId = installed?.identifier || null;
      entry.attachMs = Math.round(performance.now() - t0);
      lastAttachMs = entry.attachMs;
      lastError = '';
      log(`Attached hub target ${targetId.slice(0, 8)} in ${entry.attachMs}ms (${mode})`);
    } catch (error) {
      const current = pageClients.get(targetId);
      if (current && current.wsUrl === wsUrl) {
        current.client.close();
        pageClients.delete(targetId);
      }
      lastError = error?.message || String(error);
    } finally {
      attaching.delete(targetId);
    }
  }

  function handleDiscoveredTarget(info) {
    if (stopped || !info || !activePort) return;
    const target = {
      id: info.targetId || info.id,
      type: info.type,
      title: info.title || '',
      url: info.url || ''
    };
    if (!isHubTarget(target)) return;
    const wsUrl = info.webSocketDebuggerUrl || `ws://127.0.0.1:${activePort}/devtools/page/${target.id}`;
    void attachPageTarget(target.id, target.url, wsUrl);
  }

  async function syncTargetsViaHttp(port) {
    const list = await fetchTargets(`http://127.0.0.1:${port}/json/list`, 3000);
    if (stopped || !Array.isArray(list)) return;
    const aliveIds = new Set();
    for (const target of list) {
      if (!isHubTarget(target)) continue;
      aliveIds.add(target.id);
      void attachPageTarget(target.id, target.url, target.webSocketDebuggerUrl);
    }
    for (const [id, entry] of pageClients) {
      if (!aliveIds.has(id)) {
        entry.client.close();
        pageClients.delete(id);
      }
    }
  }

  function scheduleReconnect(delayMs) {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectBrowser();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function connectBrowser({ forceBrowserWs = false } = {}) {
    if (stopped) return;
    if (connecting) {
      reconnectPending = true;
      return;
    }
    connecting = true;
    try {
      const portInfo = readDevToolsActivePort(portFile);
      if (!portInfo) {
        mode = 'waiting-port';
        lastError = 'DevToolsActivePort not found (launch Antigravity with --remote-debugging-port=0)';
        backoffMs = Math.min(2000, Math.round(backoffMs * 1.5));
        scheduleReconnect(backoffMs);
        return;
      }

      const endpointChanged = Boolean(portInfo.browserWsUrl && portInfo.browserWsUrl !== browserEndpoint);
      activePort = portInfo.port;
      backoffMs = 80;

      if (browserClient && browserEndpoint === portInfo.browserWsUrl && browserClient.socket.readyState === 1) {
        return;
      }
      if (browserClient) {
        browserClient.close();
        browserClient = null;
        browserEndpoint = '';
      }

      const shouldTryBrowserWs = Boolean(
        portInfo.browserWsUrl &&
        (forceBrowserWs || endpointChanged || mode !== 'poll-fallback' || (Date.now() - lastBrowserWsAttemptAt) >= 15_000)
      );

      if (shouldTryBrowserWs) {
        lastBrowserWsAttemptAt = Date.now();
        try {
          const client = await connect(portInfo.browserWsUrl);
          if (stopped) {
            client.close();
            return;
          }
          browserClient = client;
          browserEndpoint = portInfo.browserWsUrl;
          mode = 'event-driven';
          lastError = '';

          client.onEvent(msg => {
            if (msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') {
              handleDiscoveredTarget(msg.params?.targetInfo);
            } else if (msg.method === 'Target.targetDestroyed') {
              const id = msg.params?.targetId;
              const entry = id && pageClients.get(id);
              if (entry) {
                entry.client.close();
                pageClients.delete(id);
              }
            }
          });

          client.socket.addEventListener('close', () => {
            if (browserClient === client) {
              browserClient = null;
              browserEndpoint = '';
              if (!stopped) scheduleReconnect(250);
            }
          });

          // Event-driven discovery immediately emits targetCreated for every existing & future page target.
          await client.send('Target.setDiscoverTargets', { discover: true });
          log(`Connected event-driven CDP browser WS on port ${activePort}`);
          return;
        } catch (err) {
          lastError = err?.message || String(err);
        }
      }

      // Fallback: HTTP target list if browser WS endpoint is absent or refused.
      try {
        mode = 'poll-fallback';
        await syncTargetsViaHttp(activePort);
        lastError = '';
        scheduleReconnect(1500);
      } catch (err) {
        lastError = err?.message || String(err);
        scheduleReconnect(1000);
      }
    } finally {
      connecting = false;
      if (reconnectPending && !stopped) {
        reconnectPending = false;
        scheduleReconnect(40);
      }
    }
  }

  // Watch DevToolsActivePort directory so Antigravity restarts reconnect in <50ms.
  try {
    const dir = dirname(portFile);
    const file = basename(portFile);
    if (existsSync(dir)) {
      portWatcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (stopped) return;
        if (filename && String(filename).toLowerCase() !== file.toLowerCase()) return;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        backoffMs = 80;
        lastBrowserWsAttemptAt = 0;
        scheduleReconnect(40);
      });
      portWatcher.on?.('error', () => {});
    }
  } catch {}

  // Gentle 10s health-check to recover if a renderer reloads without firing targetInfoChanged.
  healthTimer = setInterval(async () => {
    if (stopped) return;
    if ((!browserClient || browserClient.socket.readyState !== 1) && !connecting && !reconnectTimer) {
      void connectBrowser();
      return;
    }
    for (const [id, entry] of pageClients) {
      try {
        const res = await entry.client.send('Runtime.evaluate', {
          expression: `Boolean(globalThis.__agyQuotaTelemetry?.healthy && globalThis.__agyQuotaTelemetry?.bundleHash === ${JSON.stringify(assets.bundleHash)})`,
          returnByValue: true
        }, 3000);
        if (res?.result?.value === false) {
          const source = buildRendererSource({ origin: entry.origin, settings: settings.get(), assets });
          await entry.client.send('Runtime.evaluate', { expression: source });
        }
      } catch {
        entry.client.close();
        pageClients.delete(id);
      }
    }
  }, 10_000);
  healthTimer.unref?.();

  void connectBrowser();

  async function stop() {
    stopped = true;
    unsubSettings();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    try { portWatcher?.close(); } catch {}
    portWatcher = null;
    for (const entry of pageClients.values()) {
      try {
        await entry.client.send('Runtime.evaluate', {
          expression: 'try { globalThis.__agyQuotaTelemetry?.dispose?.(); } catch {}',
          silent: true
        }, 1000).catch(() => {});
        if (entry.scriptId) {
          await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.scriptId }, 1000).catch(() => {});
        }
      } catch {}
      entry.client.close();
    }
    pageClients.clear();
    if (browserClient) {
      browserClient.close();
      browserClient = null;
    }
  }

  stop.health = () => ({
    healthy: pageClients.size > 0 || (mode === 'event-driven' && Boolean(browserClient)),
    connected: Boolean(browserClient && browserClient.socket.readyState === 1) || pageClients.size > 0,
    mode,
    port: activePort,
    attachedTargets: pageClients.size,
    lastAttachMs,
    bundleBytes: assets.rawBytes,
    uptimeMs: Date.now() - startedAt,
    version: assets.version,
    error: lastError
  });

  stop.handleRpc = handleRpc;
  stop.getQuotaState = () => quotaState;
  return stop;
}
