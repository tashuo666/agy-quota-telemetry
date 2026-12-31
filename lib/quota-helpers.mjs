export function quotaGroupMeta(group = {}, index = 0) {
  const displayName = String(group?.displayName || '').trim();
  const bucketIds = (Array.isArray(group?.buckets) ? group.buckets : [])
    .map(b => String(b?.bucketId || ''))
    .join(' ');
  const combined = `${displayName} ${bucketIds}`;
  if (/argon/i.test(combined)) {
    return { key: 'argon', shortName: 'Argon', compactName: 'Argon' };
  }
  if (/claude|gpt|openai|\b3p\b/i.test(combined)) {
    return { key: 'claude', shortName: 'Claude / GPT', compactName: 'Claude/GPT' };
  }
  if (/gemini/i.test(combined)) {
    return { key: 'gemini', shortName: 'Gemini', compactName: 'Gemini' };
  }
  const slug = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const label = displayName || `Group ${index + 1}`;
  return { key: slug || `group-${index}`, shortName: label, compactName: label };
}

export function timestampToMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === 'object' && value.seconds != null) {
    const sec = Number(value.seconds);
    const nanos = Number(value.nanos) || 0;
    if (Number.isFinite(sec)) return sec * 1000 + Math.floor(nanos / 1e6);
  }
  return null;
}

export function readBucketFraction(bucket) {
  const raw = bucket?.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value
    : bucket?.remainingFraction;
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(0, Math.min(1, raw))
    : null;
}

export function readBucketResetMs(bucket, fraction = readBucketFraction(bucket)) {
  if (fraction != null && fraction >= 1 && bucket?.description === '') return null;
  return timestampToMs(bucket?.resetTime ?? bucket?.resetTimeMs ?? bucket?.resetAt);
}

export function readBucketWindow(bucket) {
  return bucket?.window === 'weekly' || /weekly/i.test(String(bucket?.bucketId || ''))
    ? 'weekly'
    : '5h';
}

export function resolveModelQuotaGroup(modelLabel = '', groups = []) {
  let raw = String(modelLabel || '').trim();
  if (!raw) return '';
  const isOrchestrator = /^orchestrator\b/i.test(raw);
  if (isOrchestrator) {
    const inner = raw.match(/\(([^)]+)\)/);
    if (inner?.[1]) raw = inner[1].trim();
  }
  const list = Array.isArray(groups) ? groups : [];
  const groupKeys = list.map((g, i) => (typeof g?.key === 'string' && g.key) ? g.key : quotaGroupMeta(g, i).key);
  const hasArgon = !list.length || groupKeys.includes('argon');
  if (hasArgon && /argon/i.test(raw)) return 'argon';
  if (/claude|gpt|openai|\b3p\b/i.test(raw)) return 'claude';
  if (isOrchestrator || /gemini|argon/i.test(raw)) return 'gemini';
  return '';
}

export function resolveComposerQuotaBuckets(groups = [], modelLabel = '') {
  if (!Array.isArray(groups) || !groups.length) return null;
  const wantKey = resolveModelQuotaGroup(modelLabel, groups) || 'gemini';
  const matchGroup = groups.find((g, i) => quotaGroupMeta(g, i).key === wantKey) || groups[0];
  if (!matchGroup) return null;
  const buckets = (Array.isArray(matchGroup.buckets) ? matchGroup.buckets : [])
    .filter(b => b && b.disabled !== true)
    .map(b => {
      const fraction = readBucketFraction(b);
      if (fraction == null) return null;
      return {
        bucketId: b.bucketId || '',
        window: readBucketWindow(b),
        fraction,
        resetMs: readBucketResetMs(b, fraction)
      };
    })
    .filter(Boolean);
  if (!buckets.length) return null;
  return {
    fiveH: buckets.find(b => b.window === '5h') || null,
    weekly: buckets.find(b => b.window === 'weekly') || null,
    groupName: matchGroup.displayName || ''
  };
}

export function resolveComposerQuota(groups = [], modelLabel = '', winMode = 'auto') {
  const resolved = resolveComposerQuotaBuckets(groups, modelLabel);
  if (!resolved) return null;
  const { fiveH, weekly, groupName } = resolved;
  const mode = winMode || 'auto';
  const active = mode === 'weekly'
    ? (weekly || fiveH)
    : (mode === '5h' || mode === 'both')
      ? (fiveH || weekly)
      : (fiveH && weekly)
        ? (weekly.fraction < fiveH.fraction ? weekly : fiveH)
        : (fiveH || weekly);
  return active ? { fraction: active.fraction, window: active.window, resetMs: active.resetMs, groupName } : null;
}

export function resolveComposerQuotaItems(groups = [], modelLabel = '', winMode = 'both') {
  const resolved = resolveComposerQuotaBuckets(groups, modelLabel);
  if (!resolved) return [];
  const { fiveH, weekly, groupName } = resolved;
  if (winMode === 'both') {
    const items = [];
    if (fiveH) items.push({ ...fiveH, groupName });
    if (weekly) items.push({ ...weekly, groupName });
    return items;
  }
  const single = resolveComposerQuota(groups, modelLabel, winMode);
  return single ? [single] : [];
}

export function weeklyPaceSummary(bucket, now = Date.now()) {
  if (!bucket || typeof bucket !== 'object' || !Number.isFinite(now)) return null;
  const isWeekly = bucket.isWeekly === true ||
    (bucket.isWeekly !== false && readBucketWindow(bucket) === 'weekly');
  if (!isWeekly) return null;
  const rawFrac = readBucketFraction(bucket);
  if (rawFrac == null) return null;
  const resetTimeMs = readBucketResetMs(bucket, rawFrac);
  if (resetTimeMs == null || resetTimeMs <= now) return null;

  const DAY_MS = 86_400_000;
  const SEVEN_DAYS_MS = 7 * DAY_MS;
  const EARLY_MS = 6 * 3_600_000;
  const EPS = 1e-9;

  const cycleStartMs = Number.isFinite(bucket.cycleStartMs) && bucket.cycleStartMs > 0 && bucket.cycleStartMs < resetTimeMs
    ? bucket.cycleStartMs
    : (resetTimeMs - SEVEN_DAYS_MS);
  const cycleDurationMs = Math.max(DAY_MS, resetTimeMs - cycleStartMs);
  const elapsedMs = Math.max(0, Math.min(cycleDurationMs, now - cycleStartMs));
  const remainingMs = Math.max(0, resetTimeMs - now);
  const elapsedDays = elapsedMs / DAY_MS;
  const totalDays = cycleDurationMs / DAY_MS;
  const remainingDays = remainingMs / DAY_MS;
  const totalCycleDays = Math.max(1, Math.round(totalDays));
  const dayIndex = Math.min(totalCycleDays, Math.max(1, Math.floor(elapsedDays) + 1));
  const expectedRemainingFraction = Math.max(0, Math.min(1, remainingMs / cycleDurationMs));
  const usedFraction = Math.max(0, Math.min(1, 1 - rawFrac));
  const deltaFraction = rawFrac - expectedRemainingFraction;

  let status = 'steady';
  if (rawFrac >= 0.999) status = 'untouched';
  else if (elapsedMs < EARLY_MS) status = 'early';
  else if (deltaFraction <= -0.10 + EPS) status = 'fast';
  else if (deltaFraction >= 0.05 - EPS) status = 'surplus';

  const isFinalDay = remainingDays > 0 && remainingDays < 1;
  const dailyBudgetFraction = remainingDays >= 1 ? rawFrac / remainingDays : (remainingDays > 0 ? rawFrac : 0);
  let projectedDaysLeft = null;
  if (elapsedMs >= EARLY_MS && usedFraction >= 0.02 - EPS && elapsedDays > 0) {
    const usedRatePerDay = usedFraction / elapsedDays;
    if (usedRatePerDay > 0) projectedDaysLeft = Math.min(99, rawFrac / usedRatePerDay);
  }
  return {
    cycleStartMs,
    resetTimeMs,
    cycleDurationMs,
    elapsedMs,
    remainingMs,
    elapsedDays,
    totalDays,
    remainingDays,
    dayIndex,
    totalCycleDays,
    remainingFraction: rawFrac,
    usedFraction,
    expectedRemainingFraction,
    deltaFraction,
    status,
    dailyBudgetFraction,
    isFinalDay,
    projectedDaysLeft,
    willLastUntilReset: projectedDaysLeft != null && projectedDaysLeft >= remainingDays - EPS
  };
}

export function formatCompactCountdown(resetTimeMs, now = Date.now(), language = 'zh-CN') {
  if (!Number.isFinite(resetTimeMs)) return '';
  const diffMs = resetTimeMs - now;
  if (diffMs <= 0) return '';
  const totalMin = Math.max(1, Math.ceil(diffMs / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (String(language || '').startsWith('zh')) {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时后` : `${days}天后`;
    if (hours > 0) return mins > 0 ? `${hours}小时${mins}分后` : `${hours}小时后`;
    return `${mins}分后`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}
