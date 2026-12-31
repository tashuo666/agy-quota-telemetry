import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { shortModelName } from './context.mjs';
import { readDatabase, walFileStamp } from './database.mjs';
import { modelIdentity } from './metrics.mjs';
import { estimateCacheSavingsUsd, estimateRequestsCostUsd } from './pricing.mjs';
import { quotaGroupMeta, readBucketFraction, readBucketResetMs, readBucketWindow } from './quota-helpers.mjs';

const DAY_MS = 86_400_000;
const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEKLY_MS = 7 * DAY_MS;

export const USAGE_PRESETS = Object.freeze(['weeklyQuota', '5hQuota', 'today', '7d']);

const num = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (/claude|gpt/i.test(raw)) return 'claude';
  if (hasArgonPool && /argon/i.test(raw)) return 'argon';
  if (/gemini|orchestrator/i.test(raw)) return 'gemini';
  return '';
}

function buildCycleWindow(preset, { groups = [], fetchedAtMs = null, now = Date.now() } = {}) {
  const isWeekly = preset === 'weeklyQuota';
  const targetWindow = isWeekly ? 'weekly' : '5h';
  const durationMs = isWeekly ? WEEKLY_MS : FIVE_HOURS_MS;
  const rollingStart = now - durationMs;

  const pools = [];
  const poolMap = new Map();
  const list = Array.isArray(groups) ? groups : [];
  for (let i = 0; i < list.length; i++) {
    const group = list[i];
    const meta = quotaGroupMeta(group, i);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (!bucket || bucket.disabled === true) continue;
      if (readBucketWindow(bucket) !== targetWindow) continue;
      const remainingFraction = readBucketFraction(bucket);
      const resetTimeMs = readBucketResetMs(bucket, remainingFraction);
      let state = 'unknown';
      let startMs = rollingStart;
      if (Number.isFinite(resetTimeMs)) {
        if (resetTimeMs > now) {
          state = 'active';
          startMs = resetTimeMs - durationMs;
        } else {
          state = 'expired';
          startMs = Math.max(resetTimeMs, rollingStart);
        }
      } else if (remainingFraction != null && remainingFraction >= 1) {
        state = 'unstarted';
        startMs = Number.isFinite(fetchedAtMs) && fetchedAtMs <= now ? fetchedAtMs : now;
      }
      const pool = {
        key: meta.key,
        label: meta.compactName,
        bucketId: String(bucket?.bucketId || ''),
        remainingFraction,
        resetTimeMs: Number.isFinite(resetTimeMs) ? resetTimeMs : null,
        startMs,
        state
      };
      if (!poolMap.has(meta.key) || (state === 'active' && poolMap.get(meta.key).state !== 'active')) {
        if (poolMap.has(meta.key)) {
          const idx = pools.findIndex(p => p.key === meta.key);
          if (idx >= 0) pools[idx] = pool;
        } else {
          pools.push(pool);
        }
        poolMap.set(meta.key, pool);
      }
    }
  }

  const activePools = pools.filter(p => p.state === 'active');
  const expiredPools = pools.filter(p => p.state === 'expired');
  let status = 'fallback';
  let startMs = rollingStart;
  let resetTimeMs = null;

  if (activePools.length > 0) {
    status = 'active';
    startMs = Math.min(...activePools.concat(expiredPools).map(p => p.startMs));
    resetTimeMs = Math.min(...activePools.map(p => p.resetTimeMs));
  } else if (expiredPools.some(p => p.resetTimeMs > rollingStart)) {
    status = 'expired';
    startMs = Math.min(...expiredPools.map(p => p.startMs));
  } else if (pools.length > 0 && pools.every(p => p.state === 'unstarted')) {
    status = 'unstarted';
    startMs = Math.min(...pools.map(p => p.startMs));
  }

  const hasArgonPool = poolMap.has('argon');
  const match = request => {
    if (!request || !Number.isFinite(request.timestampMs) || request.timestampMs > now) return false;
    const billedAt = request.timestampMs + (Number.isFinite(request.durationMs) && request.durationMs > 0 ? request.durationMs : 0);
    if (billedAt < startMs || billedAt > now) return false;
    const poolKey = requestQuotaPoolKey(request.model, hasArgonPool);
    const pool = poolKey ? poolMap.get(poolKey) : null;
    if (pool) {
      if (pool.state === 'active' || pool.state === 'expired') return billedAt >= pool.startMs;
      if (pool.state === 'unstarted') return Number.isFinite(fetchedAtMs) && fetchedAtMs <= now ? billedAt >= fetchedAtMs : false;
    }
    if (status === 'unstarted') return Number.isFinite(fetchedAtMs) && fetchedAtMs <= now ? billedAt >= fetchedAtMs : false;
    return true;
  };

  return { preset, startMs, endMs: now, resetTimeMs, status, pools, hasArgonPool, match };
}

export function resolveQuotaCycleWindow(preset = 'weeklyQuota', { groups = [], fetchedAtMs = null, now = Date.now() } = {}) {
  const cleanPreset = USAGE_PRESETS.includes(preset) ? preset : 'weeklyQuota';
  if (cleanPreset === 'today') {
    const startDate = new Date(now);
    startDate.setHours(0, 0, 0, 0);
    const startMs = startDate.getTime();
    return {
      preset: cleanPreset,
      startMs,
      endMs: now,
      resetTimeMs: null,
      status: 'calendar',
      pools: [],
      hasArgonPool: false,
      match: req => req && Number.isFinite(req.timestampMs) && req.timestampMs >= startMs && req.timestampMs <= now
    };
  }
  if (cleanPreset === '7d') {
    const startMs = now - WEEKLY_MS;
    return {
      preset: cleanPreset,
      startMs,
      endMs: now,
      resetTimeMs: null,
      status: 'rolling',
      pools: [],
      hasArgonPool: false,
      match: req => req && Number.isFinite(req.timestampMs) && req.timestampMs >= startMs && req.timestampMs <= now
    };
  }
  return buildCycleWindow(cleanPreset, { groups, fetchedAtMs, now });
}

function extractCompactRequests(database) {
  if (!database) return [];
  const out = [];
  const times = database.times instanceof Map ? database.times : new Map();

  for (const g of database.generations || []) {
    if (!g) continue;
    const inputTokens = num(g.inputTokens);
    const cacheReadTokens = num(g.cacheReadTokens);
    const outputTokens = num(g.outputTokens);
    const thinkingTokens = num(g.thinkingTokens);
    if (!(inputTokens + cacheReadTokens + outputTokens)) continue;

    const stepTimes = (g.stepIndices || []).map(idx => times.get(idx)).filter(Boolean);
    const createdList = stepTimes.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = createdList.length ? Math.min(...createdList) : null;
    if (!Number.isFinite(timestampMs)) continue;

    let durationMs = null;
    if (Number.isFinite(g.ttftMs) && Number.isFinite(g.streamingMs)) {
      durationMs = Math.max(0, g.ttftMs) + Math.max(0, g.streamingMs);
    } else if (stepTimes.length === 1) {
      const s = stepTimes[0].createdMs ?? stepTimes[0].startedMs;
      const e = stepTimes[0].finishedMs ?? stepTimes[0].completedMs;
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) durationMs = e - s;
    }

    out.push({
      model: g.modelName || '',
      role: g.role || '',
      timestampMs,
      durationMs,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens
    });
  }

  for (const cp of database.checkpointRequests || []) {
    if (!cp) continue;
    const inputTokens = num(cp.inputTokens);
    const cacheReadTokens = num(cp.cacheReadTokens);
    const outputTokens = num(cp.outputTokens);
    if (!(inputTokens + cacheReadTokens + outputTokens)) continue;
    if (!Number.isFinite(cp.timestampMs)) continue;
    out.push({
      model: cp.modelName || '',
      role: cp.isCompaction !== false ? 'compaction' : 'checkpoint',
      timestampMs: cp.timestampMs,
      durationMs: Number.isFinite(cp.durationMs) && cp.durationMs > 0 ? cp.durationMs : null,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens: num(cp.thinkingTokens)
    });
  }

  return out;
}

function fileMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

export function createUsageAggregator({ appDataDir, readDb = readDatabase, maxCacheEntries = 512 } = {}) {
  const cache = new Map(); // convId -> { stamp, requests, isSubagent }

  function getConversationEntry(convDir, convId, force = false) {
    const dbPath = join(convDir, `${convId}.db`);
    let dbStat;
    try { dbStat = statSync(dbPath); } catch { return { requests: [], isSubagent: false }; }
    const walPath = `${dbPath}-wal`;
    const walStamp = walFileStamp(walPath);
    const stamp = `${dbStat.mtimeMs}:${dbStat.size}|${walStamp === null ? 'err' : (walStamp || '')}`;
    const cached = cache.get(convId);
    if (!force && cached && cached.stamp === stamp && walStamp !== null) {
      return cached;
    }
    let db = null;
    try {
      db = readDb(appDataDir, convId);
    } catch {
      return { requests: [], isSubagent: false };
    }
    const requests = extractCompactRequests(db);
    const meta = db?.trajectoryMeta || null;
    const isSubagent = Boolean(
      meta && (
        (meta.parentConversationId && meta.parentConversationId !== convId) ||
        meta.nestingDepth > 0 ||
        (meta.rootConversationId && meta.rootConversationId !== convId)
      )
    );
    const entry = { stamp, requests, isSubagent };
    cache.delete(convId);
    if (cache.size >= maxCacheEntries) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(convId, entry);
    return entry;
  }

  function summarize({ preset = 'weeklyQuota', quotaState = null, now = Date.now(), force = false } = {}) {
    const t0 = performance.now();
    const cleanPreset = USAGE_PRESETS.includes(preset) ? preset : 'weeklyQuota';
    const window = resolveQuotaCycleWindow(cleanPreset, {
      groups: quotaState?.groups || [],
      fetchedAtMs: quotaState?.fetchedAtMs ?? null,
      now
    });

    const convDir = join(appDataDir, 'conversations');
    const matched = [];
    const rootMatched = [];
    const subagentMatched = [];
    const convIds = new Set();
    const rootConvIds = new Set();
    const subagentConvIds = new Set();
    let rootTokens = 0;
    let subagentTokens = 0;

    if (existsSync(convDir)) {
      let entries = [];
      try { entries = readdirSync(convDir); } catch { entries = []; }
      for (const name of entries) {
        if (!name.endsWith('.db')) continue;
        const convId = name.slice(0, -3);
        if (!convId) continue;
        const dbPath = join(convDir, name);
        const latestMtime = Math.max(fileMtimeMs(dbPath), fileMtimeMs(`${dbPath}-wal`));
        // Skip conversations untouched before the cycle window started (1m buffer for clock skew).
        if (latestMtime > 0 && latestMtime < window.startMs - 60_000) continue;
        const { requests: reqs, isSubagent } = getConversationEntry(convDir, convId, force);
        for (const req of reqs) {
          if (window.match(req)) {
            matched.push(req);
            convIds.add(convId);
            const tok = req.inputTokens + req.cacheReadTokens + req.outputTokens;
            if (isSubagent) {
              subagentMatched.push(req);
              subagentConvIds.add(convId);
              subagentTokens += tok;
            } else {
              rootMatched.push(req);
              rootConvIds.add(convId);
              rootTokens += tok;
            }
          }
        }
      }
    }

    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    const poolBuckets = new Map();
    for (const p of window.pools) {
      poolBuckets.set(p.key, { pool: p, requests: [], totalTokens: 0 });
    }
    const modelGroups = new Map();

    for (const r of matched) {
      inputTokens += r.inputTokens;
      cacheReadTokens += r.cacheReadTokens;
      outputTokens += r.outputTokens;
      thinkingTokens += r.thinkingTokens;
      const reqTotal = r.inputTokens + r.cacheReadTokens + r.outputTokens;

      const pKey = requestQuotaPoolKey(r.model, window.hasArgonPool);
      if (pKey && poolBuckets.has(pKey)) {
        const pb = poolBuckets.get(pKey);
        pb.requests.push(r);
        pb.totalTokens += reqTotal;
      }

      const rawModel = String(r.model || '').trim() || 'Unknown';
      const id = modelIdentity(rawModel).id || rawModel.toLowerCase();
      let mg = modelGroups.get(id);
      if (!mg) {
        mg = {
          id,
          modelName: rawModel,
          shortName: shortModelName(rawModel) || rawModel,
          requests: [],
          totalTokens: 0
        };
        modelGroups.set(id, mg);
      }
      mg.modelName = rawModel;
      mg.requests.push(r);
      mg.totalTokens += reqTotal;
    }

    const totalIn = inputTokens + cacheReadTokens;
    const totalTokens = totalIn + outputTokens;
    const costUsd = estimateRequestsCostUsd(matched);
    const rootCostUsd = estimateRequestsCostUsd(rootMatched);
    const subagentCostUsd = estimateRequestsCostUsd(subagentMatched);
    const cacheSavingsUsd = estimateCacheSavingsUsd(matched);

    const pools = [...poolBuckets.values()].map(({ pool, requests, totalTokens: pTokens }) => {
      const remPct = pool.remainingFraction != null ? Math.round(pool.remainingFraction * 100) : null;
      const usedPct = pool.remainingFraction != null ? Math.max(0, Math.min(100, 100 - remPct)) : null;
      return {
        key: pool.key,
        label: pool.label,
        state: pool.state,
        startMs: pool.startMs,
        resetTimeMs: pool.resetTimeMs,
        remainingPercent: remPct,
        usedPercent: usedPct,
        totalTokens: pTokens,
        requestCount: requests.length,
        costUsd: estimateRequestsCostUsd(requests)
      };
    });

    const models = [...modelGroups.values()]
      .map(mg => ({
        id: mg.id,
        shortName: mg.shortName,
        modelName: mg.modelName,
        requestCount: mg.requests.length,
        totalTokens: mg.totalTokens,
        costUsd: estimateRequestsCostUsd(mg.requests)
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount);

    return {
      preset: cleanPreset,
      status: window.status,
      startMs: window.startMs,
      endMs: window.endMs,
      resetTimeMs: window.resetTimeMs,
      quotaSyncedAtMs: Number.isFinite(quotaState?.fetchedAtMs) ? quotaState.fetchedAtMs : null,
      conversationCount: convIds.size,
      rootConversationCount: rootConvIds.size,
      subagentConversationCount: subagentConvIds.size,
      requestCount: matched.length,
      rootRequestCount: rootMatched.length,
      subagentRequestCount: subagentMatched.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      rootTotalTokens: rootTokens,
      subagentTotalTokens: subagentTokens,
      cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
      costUsd,
      rootCostUsd,
      subagentCostUsd,
      cacheSavingsUsd,
      pools,
      models,
      scanMs: Math.round(performance.now() - t0)
    };
  }

  return { summarize, clearCache: () => cache.clear() };
}
