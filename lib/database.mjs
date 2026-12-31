import { createRequire } from 'node:module';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fields, first, nested, string, milliseconds } from './protobuf.mjs';

let DatabaseSync;
try {
  ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? createRequire(import.meta.url)('node:sqlite')
      : (typeof require === 'function' ? require('node:sqlite') : {})));
} catch {
  // Older Node runtimes without built-in node:sqlite gracefully fall back to transcript parsing.
}

export const hasSqlite = typeof DatabaseSync === 'function';
const cache = new Map();
const DATABASE_CACHE_LIMIT = 64;
const lineageMetaCache = new Map();
const LINEAGE_CACHE_LIMIT = 8192;
const VALID_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;

const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini Argon (High)'],
  [1418, 'Gemini Argon (Medium)'],
  [1419, 'Gemini Argon (Low)'],
  [1427, 'Gemini Carbon (High)'],
  [1437, 'Gemini Carbon (Medium)'],
  [1525, 'Gemini Hydrogen (High)'],
  [1526, 'Gemini Hydrogen (Medium)'],
  [1527, 'Gemini Hydrogen (Low)'],
  [1528, 'Gemini Hydrogen (XHigh)'],
  [1530, 'Gemini Hydrogen (High)'],
  [1531, 'Gemini Hydrogen (XHigh)'],
  [1532, 'Gemini Neon (High)'],
  [1533, 'Gemini Neon (Medium)'],
  [1535, 'Gemini Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini Hydrogen (Orchestrator)']
]);

export const knownModelName = modelEnum => KNOWN_MODEL_ENUMS.get(modelEnum) || '';

export function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const plannerConfig = nested(generation, 3);
  const planExecute = nested(plannerConfig, 60);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;
  return {
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices: (generation.get(2) || []).flatMap(value => {
      if (typeof value === 'number') return [value];
      const indices = [];
      let index = 0;
      let shift = 0;
      for (const byte of value) {
        index |= (byte & 127) << shift;
        if (byte & 128) shift += 7;
        else {
          indices.push(index);
          index = 0;
          shift = 0;
        }
      }
      return indices;
    }),
    modelName: string(chat, 21) || string(chat, 19) || KNOWN_MODEL_ENUMS.get(modelEnum) || '',
    responseModel: string(chat, 19),
    responseModelFull: string(chat, 22),
    apiProvider: first(usage, 6, 0) || null,
    serviceTier: string(usage, 13),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: usage.has(2) || usage.has(5) ? first(usage, 2, 0) + first(usage, 5, 0) : null,
    inputTokens: first(usage, 2, 0),
    cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    requestId: (() => {
      for (const b of chat.get(20) || []) {
        const entry = fields(b);
        if (string(entry, 1) === 'request_id') return string(entry, 2);
      }
      return '';
    })(),
    retries: first(chat, 14, 0),
    retryErrors: (chat.get(17) || []).map(b => string(fields(b), 3)).filter(Boolean),
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context: first(context, 4, 0) > 0 ? {
      usedTokens: first(context, 1, 0),
      maxTokens: first(context, 4),
      categories: (breakdown.get(1) || []).map((b, index) => {
        const group = fields(b);
        const children = (group.get(5) || []).map(childBytes => {
          const child = fields(childBytes);
          return { label: string(child, 1), tokens: first(child, 3, 0) };
        });
        return { key: `group-${index}`, label: string(group, 1), tokens: first(group, 4, 0), children, tone: 'active' };
      })
    } : null
  };
}

function estimateTextTokens(text = '') {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0x3000 && code <= 0x303F) ||
      (code >= 0xFF00 && code <= 0xFFEF)
    ) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

export function decodeTrajectoryMetadata(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const f = fields(bytes);
    const spec = nested(f, 8);
    const def = nested(f, 4);
    const createdAtMs = milliseconds(first(f, 2));
    const parentConversationId = string(f, 5).trim();
    const rootConversationId = string(f, 6).trim();
    const nestingDepth = first(f, 17, 0) || 0;
    const typeName = (string(spec, 1) || string(def, 1)).trim();
    const role = string(spec, 2).trim();
    return {
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
      parentConversationId,
      rootConversationId,
      nestingDepth,
      role,
      typeName
    };
  } catch {
    return null;
  }
}

export function decodeCheckpointTokens(stepPayload) {
  if (!stepPayload || !stepPayload.length) return 0;
  try {
    const payload = fields(stepPayload);
    const cp = nested(payload, 30);
    if (!cp || !cp.size) return 0;
    const summary = string(cp, 5);
    let tokens = estimateTextTokens(summary);
    for (const reqBuf of cp.get(30) || []) {
      if (typeof reqBuf === 'number') continue;
      tokens += estimateTextTokens(string(fields(reqBuf), 1));
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

export function classifyCheckpoint(stepPayload, { status = null, hasStatus = false, hasPayload = true } = {}) {
  if (!hasPayload) {
    return { isCompaction: !hasStatus || status === 3 || status === 5, summaryTokens: 0 };
  }
  if (stepPayload && stepPayload.length) {
    try {
      const payload = fields(stepPayload);
      const cp = nested(payload, 30);
      if (cp && cp.size) {
        if (string(cp, 5)) {
          return { isCompaction: true, summaryTokens: decodeCheckpointTokens(stepPayload) };
        }
        return { isCompaction: false, summaryTokens: 0 };
      }
      if (hasStatus && status === 5) return { isCompaction: true, summaryTokens: 0 };
      return { isCompaction: false, summaryTokens: 0 };
    } catch {
      return { isCompaction: false, summaryTokens: 0 };
    }
  }
  if (hasStatus && status === 5) return { isCompaction: true, summaryTokens: 0 };
  return { isCompaction: false, summaryTokens: 0 };
}

function fileStamp(filePath) {
  try {
    const stat = statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '';
  }
}

export function walFileStamp(walPath) {
  try {
    const stat = statSync(walPath);
    return stat.size > 0 ? `${stat.mtimeMs}:${stat.size}` : '';
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? '' : null;
  }
}

export function databaseFilesStamp(appDataDir, conversationId) {
  if (!appDataDir || !VALID_CONV_ID_RE.test(String(conversationId || ''))) return '';
  const path = join(appDataDir, 'conversations', `${conversationId}.db`);
  const mainStamp = fileStamp(path);
  if (!mainStamp) return '';
  const walStamp = walFileStamp(`${path}-wal`);
  if (walStamp === null) return null;
  return `${mainStamp}|${walStamp}`;
}

const MAX_STAGE_ATTEMPTS = 3;
const ROLLBACK_JOURNAL_HEADER_BYTES = 28;
const MAX_STAGE_BYTES = 64 * 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;

function sourceFileState(filePath) {
  try {
    const s = statSync(filePath);
    if (!s.isFile()) return null;
    return { sig: `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`, mtimeMs: s.mtimeMs, size: s.size };
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'missing' : null;
  }
}

function rollbackJournalState(journalPath) {
  let st;
  try {
    st = lstatSync(journalPath);
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code)
      ? { active: false, sig: 'missing' }
      : { active: true, sig: null };
  }
  if (!st.isFile()) return { active: true, sig: null };
  const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  if (st.size === 0) return { active: false, sig };
  if (st.size < ROLLBACK_JOURNAL_HEADER_BYTES) return { active: true, sig };
  const buf = Buffer.alloc(ROLLBACK_JOURNAL_HEADER_BYTES);
  let fd;
  try {
    fd = openSync(journalPath, 'r');
    if (readSync(fd, buf, 0, ROLLBACK_JOURNAL_HEADER_BYTES, 0) < ROLLBACK_JOURNAL_HEADER_BYTES) {
      return { active: true, sig };
    }
  } catch {
    return { active: true, sig: null };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
  return { active: buf.some(byte => byte !== 0), sig };
}

function copyFileBounded(src, dest, maxBytes) {
  let inFd;
  let outFd;
  let copied = 0;
  const buf = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1024, maxBytes + 1)));
  try {
    inFd = openSync(src, 'r');
    outFd = openSync(dest, 'w', 0o600);
    while (true) {
      const toRead = Math.min(buf.length, Math.max(1, maxBytes - copied + 1));
      const n = readSync(inFd, buf, 0, toRead, null);
      if (n <= 0) break;
      copied += n;
      if (copied > maxBytes) throw new Error('Stage snapshot byte budget exceeded');
      let offset = 0;
      while (offset < n) offset += writeSync(outFd, buf, offset, n - offset);
    }
    return copied;
  } finally {
    if (inFd !== undefined) { try { closeSync(inFd); } catch {} }
    if (outFd !== undefined) { try { closeSync(outFd); } catch {} }
  }
}

function openReadOnlyDatabase(path, { noSidecarWrites = true, walStamp = '', initialStamp = null } = {}) {
  if (!noSidecarWrites) {
    return { db: new DatabaseSync(path, { readOnly: true }), cleanup: null, verifyConsistent: null, snapshotStamp: initialStamp };
  }
  const walPath = `${path}-wal`;
  const journalPath = `${path}-journal`;
  const journalInitial = rollbackJournalState(journalPath);
  if (journalInitial.active) throw new Error('Active SQLite rollback journal');

  if (walStamp === '') {
    const dbBefore = sourceFileState(path);
    const walBefore = sourceFileState(walPath);
    if (dbBefore && dbBefore !== 'missing' && (walBefore === 'missing' || (walBefore && walBefore.size === 0))) {
      const snapshotStamp = `${dbBefore.mtimeMs}:${dbBefore.size}|`;
      const uri = `${pathToFileURL(path).href}?mode=ro&immutable=1`;
      return {
        db: new DatabaseSync(uri, { readOnly: true }),
        cleanup: null,
        snapshotStamp,
        verifyConsistent: () => {
          const jAfter = rollbackJournalState(journalPath);
          if (jAfter.active || jAfter.sig !== journalInitial.sig) return false;
          const wAfter = sourceFileState(walPath);
          if (!wAfter || (wAfter !== 'missing' && wAfter.size > 0)) return false;
          const dAfter = sourceFileState(path);
          return Boolean(dAfter && dAfter !== 'missing' && dAfter.sig === dbBefore.sig);
        }
      };
    }
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'agy-qt-db-'));
  const stagedPath = join(stageDir, 'db.sqlite');
  const stagedWalPath = `${stagedPath}-wal`;
  try {
    for (let attempt = 0; attempt < MAX_STAGE_ATTEMPTS; attempt++) {
      const jBefore = rollbackJournalState(journalPath);
      if (jBefore.active) continue;
      const dBefore = sourceFileState(path);
      const wBefore = sourceFileState(walPath);
      if (!dBefore || dBefore === 'missing' || !wBefore) throw new Error('Unstable SQLite source');
      const walSize = wBefore === 'missing' ? 0 : wBefore.size;
      if (dBefore.size + walSize > MAX_STAGE_BYTES) throw new Error('Database exceeds stage limit');
      try {
        const copied = copyFileBounded(path, stagedPath, MAX_STAGE_BYTES);
        if (wBefore !== 'missing') copyFileBounded(walPath, stagedWalPath, MAX_STAGE_BYTES - copied);
        else rmSync(stagedWalPath, { force: true });
      } catch (err) {
        rmSync(stagedPath, { force: true });
        rmSync(stagedWalPath, { force: true });
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      const jAfter = rollbackJournalState(journalPath);
      const dAfter = sourceFileState(path);
      const wAfter = sourceFileState(walPath);
      const walMatches = wBefore === 'missing'
        ? wAfter === 'missing'
        : Boolean(wAfter && wAfter !== 'missing' && wBefore.sig === wAfter.sig);
      if (!jAfter.active && jAfter.sig === jBefore.sig && dAfter && dAfter !== 'missing' && dBefore.sig === dAfter.sig && walMatches) {
        const walPart = wBefore !== 'missing' && wBefore.size > 0 ? `${wBefore.mtimeMs}:${wBefore.size}` : '';
        return {
          db: new DatabaseSync(stagedPath),
          cleanup: () => { try { rmSync(stageDir, { recursive: true, force: true }); } catch {} },
          verifyConsistent: null,
          snapshotStamp: `${dBefore.mtimeMs}:${dBefore.size}|${walPart}`
        };
      }
      rmSync(stagedPath, { force: true });
      rmSync(stagedWalPath, { force: true });
    }
    throw new Error('SQLite source changed during staging');
  } catch (error) {
    try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

function readTrajectoryMetaFromOpenDb(db) {
  try {
    const hasMetaTbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").get();
    if (!hasMetaTbl) return null;
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get()
      || db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
    return row?.data ? decodeTrajectoryMetadata(row.data) : null;
  } catch {
    return null;
  }
}

function parseOpenDatabase(db, toolCallOwnerStepIndices = []) {
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
  const trajectoryMeta = readTrajectoryMetaFromOpenDb(db);
  const generations = [];
  const coveredSteps = new Set();
  const coveredRequestIds = new Set();
  for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
    try {
      const g = { index: row.idx, ...decodeGeneration(row.data) };
      generations.push(g);
      for (const si of g.stepIndices || []) coveredSteps.add(si);
      if (g.requestId) coveredRequestIds.add(g.requestId);
    } catch {}
  }

  const genModelsByStep = [];
  for (const g of generations) {
    const resolved = g.modelName || KNOWN_MODEL_ENUMS.get(g.modelEnum);
    if (!resolved) continue;
    const maxStep = Array.isArray(g.stepIndices) && g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
    genModelsByStep.push({ step: maxStep, genIndex: g.index, modelEnum: g.modelEnum || null, modelName: resolved });
  }
  const resolvePrecedingModel = (stepIdx, modelEnum) => {
    let best = null;
    let matchingEnum = null;
    const later = (a, b) => !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);
    for (const item of genModelsByStep) {
      if (item.step < 0 || item.step >= stepIdx) continue;
      if (later(item, best)) best = item;
      if (modelEnum && item.modelEnum === modelEnum && later(item, matchingEnum)) matchingEnum = item;
    }
    return matchingEnum?.modelName || KNOWN_MODEL_ENUMS.get(modelEnum) || best?.modelName || '';
  };

  const times = new Map();
  const checkpointSteps = [];
  const checkpointRequests = [];
  const checkpointRows = [];
  const cols = db.prepare('PRAGMA table_info(steps)').all().map(col => col.name);
  const hasStepType = cols.includes('step_type');
  const hasStatus = cols.includes('status');
  const hasPayload = cols.includes('step_payload');
  const stepQuery = hasStepType
    ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx`
    : 'SELECT idx, metadata FROM steps ORDER BY idx';

  for (const row of db.prepare(stepQuery).all()) {
    try {
      const f = fields(row.metadata);
      const createdMs = milliseconds(first(f, 1));
      const viewableMs = milliseconds(first(f, 6));
      const finishedMs = milliseconds(first(f, 7));
      const completedMs = milliseconds(first(f, 8));
      const startedMs = milliseconds(first(f, 32));
      const timing = { createdMs, viewableMs, finishedMs, completedMs, startedMs };
      times.set(row.idx, timing);
      if (f.has(4)) timing.toolCallId = string(nested(f, 4), 1);
      if (hasStepType && row.step_type === 23) {
        checkpointRows.push({ idx: row.idx, status: hasStatus ? row.status : null, metaFields: f, createdMs, finishedMs, completedMs, startedMs });
      }
    } catch {
      if (hasStepType && row.step_type === 23) {
        checkpointRows.push({ idx: row.idx, status: hasStatus ? row.status : null, metaFields: null, createdMs: null, finishedMs: null, completedMs: null, startedMs: null });
      }
    }
  }

  let latestCheckpoint = null;
  const payloadStmt = hasPayload && checkpointRows.length
    ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?')
    : null;

  for (const row of checkpointRows) {
    let stepPayload = null;
    if (payloadStmt) {
      try { stepPayload = payloadStmt.get(row.idx)?.step_payload ?? null; } catch {}
    }
    const { isCompaction, summaryTokens } = classifyCheckpoint(stepPayload, { status: row.status, hasStatus, hasPayload });
    if (isCompaction) {
      checkpointSteps.push(row.idx);
      if (!hasStatus || row.status === 3) {
        latestCheckpoint = { stepIndex: row.idx, summaryTokens };
      }
    }
    const f = row.metaFields;
    if (f && !coveredSteps.has(row.idx)) {
      const usage9 = f.has(9) ? nested(f, 9) : null;
      const hasUsage9 = Boolean(usage9 && usage9.size && (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0));
      const usage = hasUsage9 ? usage9 : nested(nested(f, 28), 2);
      if (usage && usage.size) {
        const modelEnum = first(usage, 1, 0) || null;
        const inputTokens = first(usage, 2, 0);
        const outputTokens = first(usage, 3, 0);
        const cacheReadTokens = first(usage, 5, 0);
        const thinkingTokens = first(usage, 9, 0);
        const responseTokens = first(usage, 10, 0);
        const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || '';
        if ((inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) && (!requestId || !coveredRequestIds.has(requestId))) {
          const endMs = row.completedMs ?? row.finishedMs;
          const startAnchorMs = Number.isFinite(row.createdMs) ? row.createdMs : row.startedMs;
          const durationMs = Number.isFinite(startAnchorMs) && Number.isFinite(endMs) && endMs >= startAnchorMs ? endMs - startAnchorMs : null;
          if (requestId) coveredRequestIds.add(requestId);
          checkpointRequests.push({
            stepIndex: row.idx,
            modelEnum,
            modelName: resolvePrecedingModel(row.idx, modelEnum),
            requestId,
            timestampMs: Number.isFinite(startAnchorMs) ? startAnchorMs : (Number.isFinite(endMs) ? endMs : null),
            durationMs,
            inputTokens,
            cacheReadTokens,
            outputTokens,
            thinkingTokens,
            responseTokens,
            isCompaction
          });
        }
      }
    }
  }

  const plannerToolCallIds = new Map();
  if (toolCallOwnerStepIndices.length && hasStepType && hasPayload) {
    const plannerPayload = db.prepare('SELECT step_payload FROM steps WHERE idx = ? AND step_type = 15');
    for (const index of toolCallOwnerStepIndices) {
      let ids = [];
      try {
        const row = plannerPayload.get(index);
        ids = (nested(fields(row?.step_payload), 20).get(7) || []).map(call => string(fields(call), 1));
      } catch {}
      plannerToolCallIds.set(index, ids);
    }
  }

  return { generations, times, checkpointSteps, latestCheckpoint, checkpointRequests, plannerToolCallIds, trajectoryMeta };
}

export function clearDatabaseCaches() {
  cache.clear();
  lineageMetaCache.clear();
}

export function readTrajectoryMetadata(appDataDir, conversationId, { noSidecarWrites = true, assumeExists = false } = {}) {
  if (!hasSqlite || !appDataDir || !VALID_CONV_ID_RE.test(String(conversationId || ''))) return null;
  const path = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!assumeExists && !existsSync(path)) {
    lineageMetaCache.delete(path);
    return null;
  }
  const cachedLineage = lineageMetaCache.get(path);
  if (cachedLineage) {
    if (cachedLineage.meta !== null) {
      lineageMetaCache.delete(path);
      lineageMetaCache.set(path, cachedLineage);
      return cachedLineage.meta;
    }
    const curStamp = databaseFilesStamp(appDataDir, conversationId);
    if (curStamp !== null && curStamp === cachedLineage.stamp) return null;
  }
  const cachedFull = cache.get(path);
  if (cachedFull?.value?.trajectoryMeta) {
    lineageMetaCache.delete(path);
    if (lineageMetaCache.size >= LINEAGE_CACHE_LIMIT) lineageMetaCache.delete(lineageMetaCache.keys().next().value);
    lineageMetaCache.set(path, { stamp: cachedFull.stamp, meta: cachedFull.value.trajectoryMeta });
    return cachedFull.value.trajectoryMeta;
  }
  if (assumeExists && !existsSync(path)) return null;
  const walStamp = walFileStamp(`${path}-wal`);
  const mainStamp = walStamp === null ? '' : fileStamp(path);
  const stamp = walStamp === null ? null : `${mainStamp}|${walStamp}`;

  const maxAttempts = noSidecarWrites ? MAX_STAGE_ATTEMPTS : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let db;
    let cleanup = null;
    let verifyConsistent = null;
    let snapshotStamp = null;
    try {
      const attemptWal = attempt === 0 ? walStamp : walFileStamp(`${path}-wal`);
      ({ db, cleanup, verifyConsistent, snapshotStamp } = openReadOnlyDatabase(path, {
        noSidecarWrites,
        walStamp: attemptWal,
        initialStamp: stamp
      }));
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
      const meta = readTrajectoryMetaFromOpenDb(db);
      if (verifyConsistent && !verifyConsistent()) continue;
      if (snapshotStamp !== null) {
        lineageMetaCache.delete(path);
        if (lineageMetaCache.size >= LINEAGE_CACHE_LIMIT) lineageMetaCache.delete(lineageMetaCache.keys().next().value);
        lineageMetaCache.set(path, { stamp: snapshotStamp, meta });
      }
      return meta;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
      cleanup?.();
    }
  }
  return null;
}

export function discoverDescendantConversations(appDataDir, conversationId, { seedSubagentRefs = [], maxDepth = 8, maxDescendants = 96 } = {}) {
  const rootId = String(conversationId || '').trim();
  if (!VALID_CONV_ID_RE.test(rootId)) return [];

  const childrenByParent = new Map();
  const knownById = new Map();
  const rootScopedNodes = new Map();
  const addEdge = (parentId, node) => {
    if (!parentId || !node?.id || parentId === node.id) return;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, new Map());
    const siblings = childrenByParent.get(parentId);
    if (!siblings.has(node.id)) {
      siblings.set(node.id, node);
      knownById.set(node.id, node);
    }
  };

  if (appDataDir && hasSqlite) {
    const convDir = join(appDataDir, 'conversations');
    if (existsSync(convDir)) {
      let entries = [];
      try { entries = readdirSync(convDir); } catch { entries = []; }
      for (const name of entries) {
        if (!name.endsWith('.db')) continue;
        const cid = name.slice(0, -3);
        if (!cid || cid === rootId || !VALID_CONV_ID_RE.test(cid)) continue;
        const meta = readTrajectoryMetadata(appDataDir, cid, { assumeExists: true });
        if (!meta) continue;
        const parentId = meta.parentConversationId && meta.parentConversationId !== cid
          ? meta.parentConversationId
          : (meta.rootConversationId === rootId ? rootId : '');
        if (!parentId) continue;
        const node = {
          id: cid,
          parentId,
          absoluteDepth: meta.nestingDepth || 1,
          role: meta.role || '',
          typeName: meta.typeName || '',
          title: meta.role || meta.typeName || 'Subagent',
          createdAtMs: Number.isFinite(meta.createdAtMs) ? meta.createdAtMs : null
        };
        addEdge(parentId, node);
        if (meta.rootConversationId === rootId) rootScopedNodes.set(cid, node);
      }
    }
  }

  for (const ref of Array.isArray(seedSubagentRefs) ? seedSubagentRefs : []) {
    const subId = String(ref?.id || '').trim();
    if (!subId || subId === rootId || !VALID_CONV_ID_RE.test(subId)) continue;
    const existing = knownById.get(subId);
    if (existing) {
      if (!existing.role && ref.role) existing.role = String(ref.role).trim();
      if (!existing.typeName && ref.typeName) existing.typeName = String(ref.typeName).trim();
      if ((!existing.title || existing.title === 'Subagent') && (ref.title || ref.role || ref.typeName)) {
        existing.title = String(ref.title || ref.role || ref.typeName).trim();
      }
      if (!Number.isFinite(existing.createdAtMs) && Number.isFinite(ref.createdAtMs)) {
        existing.createdAtMs = ref.createdAtMs;
      }
    } else {
      const role = String(ref.role || '').trim();
      const typeName = String(ref.typeName || '').trim();
      addEdge(rootId, {
        id: subId,
        parentId: rootId,
        absoluteDepth: 1,
        role,
        typeName,
        title: String(ref.title || role || typeName || 'Subagent').trim(),
        createdAtMs: Number.isFinite(ref.createdAtMs) ? ref.createdAtMs : null
      });
    }
  }

  const ordered = [];
  const visited = new Set([rootId]);
  const walk = (parentId, depth) => {
    if (depth > maxDepth || ordered.length >= maxDescendants) return;
    const kidsMap = childrenByParent.get(parentId);
    if (!kidsMap || !kidsMap.size) return;
    const kids = [...kidsMap.values()].sort((a, b) => {
      const ta = Number.isFinite(a.createdAtMs) ? a.createdAtMs : Infinity;
      const tb = Number.isFinite(b.createdAtMs) ? b.createdAtMs : Infinity;
      return (ta - tb) || a.id.localeCompare(b.id);
    });
    for (const child of kids) {
      if (visited.has(child.id) || ordered.length >= maxDescendants) continue;
      visited.add(child.id);
      ordered.push({ ...child, depth });
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);

  // Recover orphaned descendants whose intermediate parent DB is missing/unreadable while rootConversationId matches rootId.
  if (rootScopedNodes.size && ordered.length < maxDescendants) {
    const unvisited = [...rootScopedNodes.values()]
      .filter(n => !visited.has(n.id))
      .sort((a, b) => {
        const ta = Number.isFinite(a.createdAtMs) ? a.createdAtMs : Infinity;
        const tb = Number.isFinite(b.createdAtMs) ? b.createdAtMs : Infinity;
        return (ta - tb) || a.id.localeCompare(b.id);
      });
    const unvisitedIds = new Set(unvisited.map(n => n.id));
    for (const pass of [true, false]) {
      for (const node of unvisited) {
        if (visited.has(node.id) || ordered.length >= maxDescendants) continue;
        if (pass && unvisitedIds.has(node.parentId)) continue;
        visited.add(node.id);
        ordered.push({ ...node, parentId: rootId, depth: 1 });
        walk(node.id, 2);
      }
    }
  }
  return ordered;
}

export function readDatabase(appDataDir, conversationId, { force = false, noSidecarWrites = true, toolCallOwnerStepIndices = [] } = {}) {
  const path = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!hasSqlite || !existsSync(path)) return null;
  const walStamp = walFileStamp(`${path}-wal`);
  const mainStamp = walStamp === null ? '' : fileStamp(path);
  const stamp = walStamp === null ? null : `${mainStamp}|${walStamp}`;
  const cached = cache.get(path);
  if (!force && stamp !== null && cached?.stamp === stamp && toolCallOwnerStepIndices.every(i => cached.value.plannerToolCallIds.has(i))) {
    cache.delete(path);
    cache.set(path, cached);
    return cached.value;
  }

  const maxAttempts = noSidecarWrites ? MAX_STAGE_ATTEMPTS : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let db;
    let cleanup = null;
    let verifyConsistent = null;
    let snapshotStamp = null;
    try {
      const attemptWal = attempt === 0 ? walStamp : walFileStamp(`${path}-wal`);
      ({ db, cleanup, verifyConsistent, snapshotStamp } = openReadOnlyDatabase(path, {
        noSidecarWrites,
        walStamp: attemptWal,
        initialStamp: stamp
      }));
      const value = parseOpenDatabase(db, toolCallOwnerStepIndices);
      if (verifyConsistent && !verifyConsistent()) continue;
      if (snapshotStamp !== null) {
        cache.delete(path);
        if (cache.size >= DATABASE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
        cache.set(path, { stamp: snapshotStamp, value });
      }
      return value;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
      cleanup?.();
    }
  }
  return null;
}
