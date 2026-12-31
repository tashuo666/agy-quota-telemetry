const MS_PER_SECOND = 1000;

const KNOWN_RESPONSE_MODEL_ALIASES = {
  'gemini-pro-orchestrator': ['gemini-pro-orchestrator'],
  'gemini-pro-orchestrator-argon': ['gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-g1-pro'],
  'gemini-pro-orchestrator-neon': ['gemini-pro-orchestrator-neon'],
  'gemini-neon': ['gemini-4-neon'],
  'gemini-carbon': ['gemini-4-carbon'],
  'gemini-helium': ['gemini-4-helium'],
  'gemini-hydrogen': ['gemini-4-hydrogen'],
  'gemini-argon': ['gemini-4-argon'],
  'gemini-4-neon': ['gemini-neon'],
  'gemini-4-carbon': ['gemini-carbon'],
  'gemini-4-helium': ['gemini-helium'],
  'gemini-4-hydrogen': ['gemini-hydrogen'],
  'gemini-4-argon': ['gemini-argon'],
  'gemini-3.1-pro': ['gemini-3-1-pro'],
  'gemini-3.5-flash': ['gemini-3-5-flash'],
  'gemini-3.6-flash': ['gemini-3-6-flash'],
  'gemini-3.7-flash': ['gemini-3-7-flash'],
  'gemini-3.8-flash': ['gemini-3-8-flash'],
  'claude-opus-4.6': ['claude-opus-4-6'],
  'claude-sonnet-4.6': ['claude-sonnet-4-6'],
  'claude-opus-5.5': ['claude-opus-5-5']
};

export function modelIdentity(label = '') {
  const raw = String(label || '').trim();
  if (!raw) return { id: '', effort: '' };
  const effortMatch = raw.match(/\(\s*(low|medium|high|xhigh|extra\s+high|max|minimal)\s*\)/i);
  const effort = effortMatch ? effortMatch[1].toLowerCase().replace(/\s+/g, '') : '';
  const stripped = raw
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-|-$/g, '');
  return { id: stripped, effort };
}

function canonicalModelToken(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/(\d+)\.(\d+)/g, '$1-$2')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '');
}

function formatVariantBadge(suffix = '') {
  const clean = String(suffix || '').replace(/^[-_]+/, '').trim().toLowerCase();
  if (!clean) return 'var';
  if (/^[a-z0-9]{1,3}$/.test(clean)) return `-${clean}`;
  if (clean.startsWith('tiered')) return 'tiered';
  if (clean.startsWith('trial')) return 'trial';
  const head = clean.split(/[-_]/)[0] || clean;
  return head.length <= 12 ? head : head.slice(0, 12);
}

export function classifyModelRouting(request = {}) {
  const rawModel = String(request?.model ?? request?.modelName ?? '').trim();
  const rawResponse = String(request?.responseModel ?? '').trim();
  const { id, effort } = modelIdentity(rawModel);
  if (!rawResponse || !id) {
    return { kind: 'unknown', expectedId: id, responseModel: rawResponse, badge: '', suffix: '' };
  }
  const respCanon = canonicalModelToken(rawResponse);
  const idCanon = canonicalModelToken(id);
  const bases = new Set([idCanon, idCanon.replace(/\./g, '-')]);
  for (const alias of KNOWN_RESPONSE_MODEL_ALIASES[id] || []) {
    bases.add(canonicalModelToken(alias));
  }
  if (
    request?.modelEnum === 1669 ||
    ((id === 'gemini-4-hydrogen' || id === 'gemini-hydrogen') && /\(\s*orchestrator\s*\)/i.test(rawModel))
  ) {
    bases.add('gemini-flash-worker-agy');
  }
  const exact = new Set(bases);
  if (effort) {
    for (const base of bases) exact.add(`${base}-${effort}`);
  }
  if (exact.has(respCanon)) {
    return { kind: 'matched', expectedId: id, responseModel: rawResponse, badge: '', suffix: '' };
  }
  const sortedBases = [...bases].sort((a, b) => b.length - a.length);
  for (const base of sortedBases) {
    if (respCanon.startsWith(`${base}-`)) {
      const suffix = respCanon.slice(base.length + 1);
      return { kind: 'variant', expectedId: id, responseModel: rawResponse, badge: formatVariantBadge(suffix), suffix };
    }
  }
  return { kind: 'mismatch', expectedId: id, responseModel: rawResponse, badge: '', suffix: '' };
}

export function isAuxiliaryRequest(r) {
  return Boolean(r && (r.kind === 'compaction' || r.role === 'compaction' || r.kind === 'checkpoint' || r.role === 'checkpoint'));
}

export function summarizeResponseModels(requests = []) {
  const models = [];
  const countsMap = new Map();
  const lastByModel = new Map();
  let latest = '';
  let variantSwitched = false;
  for (const r of Array.isArray(requests) ? requests : []) {
    if (!r || isAuxiliaryRequest(r)) continue;
    const resp = typeof r.responseModel === 'string' ? r.responseModel.trim() : '';
    if (!resp) continue;
    if (!countsMap.has(resp)) {
      models.push(resp);
      countsMap.set(resp, 0);
    }
    countsMap.set(resp, countsMap.get(resp) + 1);
    latest = resp;
    const modelKey = modelIdentity(r.model || r.modelName || '').id;
    if (modelKey) {
      const prev = lastByModel.get(modelKey);
      if (prev && prev !== resp) variantSwitched = true;
      lastByModel.set(modelKey, resp);
    }
  }
  const counts = models.map(responseModel => ({ responseModel, count: countsMap.get(responseModel) || 0 }));
  return { latest, models, counts, variantSwitched };
}

export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    durationMs > 0 &&
    streamingMs != null &&
    streamingMs < 1500 &&
    (streamingMs / durationMs) < 0.06 &&
    outputTokens >= 500
  );
}

export function resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs } = {}) {
  const outTok = Number.isFinite(outputTokens) ? outputTokens : 0;
  const resolvedDurationMs = durationMs != null
    ? durationMs
    : (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);
  const bufferedTail = isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    streamingMs != null &&
    streamingMs >= 500 &&
    outTok >= 20 &&
    !bufferedTail
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const tps = outTok > 0 && tpsDurationMs != null && tpsDurationMs > 0
    ? Number((outTok * MS_PER_SECOND / tpsDurationMs).toFixed(1))
    : null;
  const wholeTps = outTok > 0 && resolvedDurationMs != null && resolvedDurationMs > 0
    ? Number((outTok * MS_PER_SECOND / resolvedDurationMs).toFixed(1))
    : null;
  const tpsMode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

function requestDuration(r) {
  if (Number.isFinite(r?.durationMs) && r.durationMs > 0) return r.durationMs;
  if (Number.isFinite(r?.ttftMs) && Number.isFinite(r?.streamingMs) && (r.ttftMs + r.streamingMs) > 0) {
    return r.ttftMs + r.streamingMs;
  }
  return null;
}

export function summarizeRequestSpeed(rows, { minStreamMs = 3000, minOutputTokens = 100, iqrFactor = 1.5, minSamplesForFence = 5 } = {}) {
  const stream = [];
  const whole = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || isAuxiliaryRequest(r)) continue;
    const outTok = Number(r.outputTokens);
    if (!(outTok > 0) || !Number.isFinite(outTok)) continue;
    const fullDuration = requestDuration(r);
    const streamMode = r.tpsMode === 'stream' || (r.tpsMode == null && r.streamingMs > 0 && r.tpsDurationMs === r.streamingMs);
    const bufferedTail = streamMode && isBufferedTailFlush(outTok, r.streamingMs, fullDuration);
    const isStream = streamMode && !bufferedTail;
    const duration = bufferedTail
      ? fullDuration
      : (r.tpsDurationMs > 0 ? r.tpsDurationMs : (isStream && r.streamingMs > 0 ? r.streamingMs : fullDuration));
    if (!(duration > 0) || !Number.isFinite(duration)) continue;
    const tps = outTok * MS_PER_SECOND / duration;
    const wholeTps = fullDuration > 0 ? outTok * MS_PER_SECOND / fullDuration : null;
    (isStream ? stream : whole).push({ output: outTok, duration, streamingMs: r.streamingMs, tps, wholeTps });
  }

  const sustained = stream.filter(r => r.streamingMs >= minStreamMs && r.output >= minOutputTokens);
  const pool = sustained.length ? sustained : stream.length ? stream : whole;
  let accepted = pool;
  if (pool.length >= minSamplesForFence) {
    const sorted = pool.map(r => r.tps).sort((a, b) => a - b);
    const quantile = p => {
      const pos = (sorted.length - 1) * p;
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
    };
    const q1 = quantile(0.25);
    const q3 = quantile(0.75);
    const fence = Math.max(q3 + iqrFactor * (q3 - q1), q3 * 1.25);
    const filtered = pool.filter(r => r.tps <= fence || (r.wholeTps != null && r.wholeTps >= r.tps * 0.5));
    if (filtered.length) accepted = filtered;
  }

  let output = 0;
  let duration = 0;
  let peak = 0;
  for (const sample of accepted) {
    output += sample.output;
    duration += sample.duration;
    peak = Math.max(peak, sample.tps);
  }
  return {
    output,
    duration,
    avgTps: duration ? output * MS_PER_SECOND / duration : null,
    peakTps: duration ? peak : null
  };
}

export function summarizeTtftValues(genuineValues = [], fallbackValues = [], lastValue) {
  const pool = genuineValues.length ? genuineValues : fallbackValues;
  const sorted = pool.slice().sort((a, b) => a - b);
  const percentile = p => {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
  };
  return {
    avgTtftMs: pool.length ? Math.round(pool.reduce((sum, v) => sum + v, 0) / pool.length) : null,
    p50TtftMs: percentile(0.5),
    p90TtftMs: percentile(0.9),
    lastTtftMs: pool.length ? Math.round(lastValue ?? pool.at(-1)) : null,
    bufferedTtftCount: fallbackValues.length,
    ttftCount: pool.length,
    genuineTtftCount: genuineValues.length
  };
}

export function isStreamStallError(message = '') {
  return /stream(?:\s+response)?\s*(?:stalled|idle|timed?\s*out)|no\s+chunk|unexpected\s+eof|socket\s+hang\s+up/i.test(String(message || ''));
}
