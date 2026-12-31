import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { contextGenerations, contextSnapshot, modelContexts, priorContextCapacity, shortModelName } from './context.mjs';
import { databaseFilesStamp, discoverDescendantConversations, readDatabase, walFileStamp } from './database.mjs';
import {
  classifyModelRouting,
  isAuxiliaryRequest,
  isBufferedTailFlush,
  isStreamStallError,
  modelIdentity,
  resolveRequestSpeed,
  summarizeRequestSpeed,
  summarizeResponseModels,
  summarizeTtftValues
} from './metrics.mjs';
import { estimateCacheSavingsUsd, estimateRequestsCostUsd } from './pricing.mjs';
import { getAppDataDir } from './paths.mjs';

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const INTERRUPTED_STREAM_RE = /^The previous model response was interrupted/i;
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;
const JSONL_CHUNK_BYTES = 64 * 1024;
export const STATE_RECENT_SPEED_LIMIT = 14;

export const isValidConversationId = id => typeof id === 'string' && VALID_ID_RE.test(id);

const transcriptPath = (id, dir = getAppDataDir()) =>
  join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');

function statStamp(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch {
    return '0:0';
  }
}

let unknownWalSeq = 0;
const subagentSummaryCache = new Map();
const SUBAGENT_SUMMARY_CACHE_LIMIT = 256;

export function clearSubagentSummaryCache() {
  subagentSummaryCache.clear();
}

function sumNullableCost(a, b) {
  const hasA = a != null && Number.isFinite(a);
  const hasB = b != null && Number.isFinite(b);
  if (!hasA && !hasB) return null;
  return (hasA ? a : 0) + (hasB ? b : 0);
}

export function conversationStateFilesStamp(conversationId, appDataDir = getAppDataDir()) {
  if (!isValidConversationId(conversationId)) return '';
  const dbBase = join(appDataDir, 'conversations', `${conversationId}.db`);
  const walStamp = walFileStamp(`${dbBase}-wal`);
  return [
    statStamp(transcriptPath(conversationId, appDataDir)),
    statStamp(dbBase),
    walStamp === null ? `err:${++unknownWalSeq}` : (walStamp || '0:0')
  ].join('|');
}

export function conversationTreeFilesStamp(conversationId, appDataDir = getAppDataDir(), { seedSubagentRefs = [] } = {}) {
  if (!isValidConversationId(conversationId)) return '';
  const baseStamp = conversationStateFilesStamp(conversationId, appDataDir);
  const descendants = discoverDescendantConversations(appDataDir, conversationId, { seedSubagentRefs });
  if (!descendants.length) return `${baseStamp}|sub:0`;
  const parts = [baseStamp, `sub:${descendants.length}`];
  for (const d of descendants) {
    const dStamp = databaseFilesStamp(appDataDir, d.id);
    parts.push(`${d.id}:${dStamp === null ? `err:${++unknownWalSeq}` : (dStamp || '0:0')}`);
  }
  return parts.join('|');
}

const isStepIndex = index => Number.isInteger(index) && index >= 0;
const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const number = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
const elapsed = (start, end) => (Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null);

function* readJsonlLines(filePath) {
  if (!existsSync(filePath)) return;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
    const endOffset = Number(stat.size);
    const buf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let pos = 0;
    let carry = [];
    let carryBytes = 0;
    let skipping = false;
    while (pos < endOffset) {
      const count = readSync(fd, buf, 0, Math.min(buf.length, endOffset - pos), pos);
      if (count <= 0) break;
      const chunk = buf.subarray(0, count);
      let sliceStart = 0;
      while (sliceStart < count) {
        const nl = chunk.indexOf(0x0a, sliceStart);
        if (nl < 0) break;
        const segment = chunk.subarray(sliceStart, nl);
        sliceStart = nl + 1;
        if (skipping || carryBytes + segment.length > MAX_JSONL_LINE_BYTES) {
          carry = [];
          carryBytes = 0;
          skipping = false;
          yield null;
          continue;
        }
        const line = carry.length ? Buffer.concat([...carry, segment]).toString('utf8') : segment.toString('utf8');
        carry = [];
        carryBytes = 0;
        if (line) yield line;
      }
      pos += count;
      if (sliceStart < count && !skipping) {
        const rem = chunk.subarray(sliceStart, count);
        if (carryBytes + rem.length > MAX_JSONL_LINE_BYTES) {
          carry = [];
          carryBytes = 0;
          skipping = true;
        } else {
          carryBytes += rem.length;
          carry.push(Buffer.from(rem));
        }
      }
    }
    if (!skipping && carry.length) {
      const tail = Buffer.concat(carry).toString('utf8');
      if (tail) yield tail;
    }
  } catch {
    return;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function* parseTranscriptLines(lines) {
  for (const line of lines) {
    if (line === null) yield { type: 'OVERSIZED' };
    else if (line) {
      try { yield JSON.parse(line); } catch {}
    }
  }
}

function resolveActiveTranscriptSteps(records, projectStep) {
  const steps = [];
  let lastIndexed = -1;
  for (const step of records) {
    if (!step || typeof step !== 'object') continue;
    const index = step.step_index;
    if (isStepIndex(index)) {
      while (lastIndexed >= 0 && steps[lastIndexed].step_index >= index) {
        steps.length = lastIndexed;
        do { lastIndexed--; } while (lastIndexed >= 0 && !isStepIndex(steps[lastIndexed].step_index));
      }
      lastIndexed = steps.length;
    }
    steps.push(projectStep ? projectStep(step, steps.at(-1)) : step);
  }
  return steps;
}

function classifyToolCall(call) {
  const name = call?.name || 'tool';
  const args = Object.fromEntries(Object.entries(call?.args || {}).map(([key, value]) => {
    if (typeof value === 'string' && value.startsWith('"')) {
      try { value = JSON.parse(value); } catch {}
    }
    return [key, value];
  }));
  const path = args.Path || args.AbsolutePath || args.DirectoryPath || args.TargetFile || '';
  const file = basename(String(path).replace(/\\/g, '/'));
  let groupKey = 'other';
  let groupLabel = '工具调用';
  let itemLabel = name;
  if (/run_command|command_status/.test(name)) {
    groupKey = 'commands';
    groupLabel = '命令';
    itemLabel = args.toolSummary || args.CommandLine || name;
  } else if (/read_file|view_file|list_dir/.test(name)) {
    groupKey = 'reads';
    groupLabel = '文件读取';
    itemLabel = file || name;
  } else if (/write_file|edit_file|replace_file/.test(name)) {
    groupKey = 'edits';
    groupLabel = '文件修改';
    itemLabel = file || name;
  } else if (/search|find_by_name/.test(name)) {
    groupKey = 'searches';
    groupLabel = '搜索';
    itemLabel = args.query || args.Query || args.Pattern || name;
  }
  return {
    groupKey,
    groupLabel,
    itemLabel: String(itemLabel),
    detailTitle: args.CommandLine || path || JSON.stringify(args),
    toolName: name
  };
}

function groupToolCalls(toolCalls) {
  const groups = new Map();
  for (const call of toolCalls) {
    if (!groups.has(call.groupKey)) {
      groups.set(call.groupKey, { groupKey: call.groupKey, groupLabel: call.groupLabel, items: [] });
    }
    groups.get(call.groupKey).items.push(call);
  }
  return [...groups.values()];
}

function toolResultsAfter(steps, plannerIndex, callCount) {
  const stepIndex = steps[plannerIndex].step_index;
  const results = [];
  for (let offset = 1; offset <= callCount; offset++) {
    const result = steps[plannerIndex + offset];
    if (!result || result.step_index !== stepIndex + offset || !['GENERIC', 'ERROR_MESSAGE'].includes(result.type)) break;
    results.push(result);
  }
  return results;
}

function buildToolCallTiming(result, database, plannerStepIndex, callIndex, call) {
  const callId = call?.id || call?.toolCallId || call?.tool_call_id || database?.plannerToolCallIds?.get(plannerStepIndex)?.[callIndex];
  const stepIndex = result?.step_index ?? plannerStepIndex + 1 + callIndex;
  const storedTiming = Number.isInteger(stepIndex) ? database?.times?.get(stepIndex) : null;
  const sameCall = Boolean(callId && callId === storedTiming?.toolCallId);
  if (callId && storedTiming?.toolCallId && !sameCall) result = null;
  const resultTiming = sameCall || (!callId && result?.type === 'GENERIC') ? storedTiming : null;
  const content = result?.type === 'GENERIC' ? result.content || '' : '';
  const matchTime = label => {
    const m = content.match(new RegExp(`${label}:\\s*([^\\r\\n]+)`));
    return m ? Date.parse(m[1]) : null;
  };
  const start = resultTiming?.startedMs ?? matchTime('Created At');
  const end = resultTiming?.completedMs ?? matchTime('Completed At');
  return { result, content, start, end, callId: sameCall ? callId : '', durationMs: elapsed(start, end) };
}

function buildToolCallRecord(stepIndex, callIndex, call, timing, { includeOutputPreview = true } = {}) {
  const { content, start, end, callId, durationMs } = timing;
  return {
    id: `step-${stepIndex}-tool-${callIndex}`,
    stepIndex,
    ...(callId ? { callId } : {}),
    ...classifyToolCall(call),
    startedAtIso: iso(start),
    completedAtIso: iso(end),
    durationMs,
    ...(includeOutputPreview ? { outputPreview: content.replace(/^(Created At|Completed At):[^\r\n]*[\r\n]+/gm, '').slice(0, 1600) } : {})
  };
}

function buildRequestEvents(database, conversationId, generationOwners, generationSpeeds) {
  const generations = (database?.generations || []).filter(g =>
    g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0
  );
  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const positiveElapsed = (start, end) => (Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : null);

  const genEvents = generations.map(g => {
    const times = (g.stepIndices || []).map(index => database.times.get(index)).filter(Boolean);
    const created = times.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    const timing = g.stepIndices?.length === 1 && (g.ttftMs == null || g.streamingMs == null) ? times[0] : null;
    const start = timing?.createdMs ?? timing?.startedMs;
    const end = timing?.finishedMs ?? timing?.completedMs;
    const ttftMs = g.ttftMs ?? positiveElapsed(start, timing?.viewableMs);
    const streamingMs = g.streamingMs ?? positiveElapsed(timing?.viewableMs, end);
    const stepDurationMs = positiveElapsed(start, end);
    const { isStreamed: _isStreamed, ...speed } = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs,
      streamingMs,
      durationMs: stepDurationMs
    });
    generationSpeeds?.set(g, { ...speed, ttftMs, streamingMs, stepDurationMs });
    const stepIndex = (g.stepIndices || []).reduce(
      (firstIdx, idx) => (Number.isInteger(idx) && (firstIdx == null || idx < firstIdx) ? idx : firstIdx),
      null
    );
    return {
      stepIndex,
      ...(generationOwners ? { turnStepIndexStart: generationOwners.get(g) ?? null } : {}),
      id: g.requestId || `${conversationId}:${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`,
      conversationId,
      timestampMs,
      model: g.modelName,
      ...(g.responseModel ? { responseModel: g.responseModel } : {}),
      ...(g.modelEnum ? { modelEnum: g.modelEnum } : {}),
      role,
      inputTokens: g.inputTokens,
      cacheReadTokens: g.cacheReadTokens,
      outputTokens: g.outputTokens,
      cacheHitPercent: g.inputTokens + g.cacheReadTokens > 0
        ? Number((g.cacheReadTokens / (g.inputTokens + g.cacheReadTokens) * 100).toFixed(1))
        : null,
      thinkingTokens: g.thinkingTokens,
      responseTokens: g.responseTokens,
      ttftMs,
      streamingMs,
      ...speed,
      error: g.error || '',
      status: g.error ? 'error' : g.outputTokens > 0 ? 'success' : 'recorded',
      retries: g.retries || 0,
      retryErrors: g.retryErrors || []
    };
  });

  const checkpointEvents = (database?.checkpointRequests || []).map(cp => {
    const isCompaction = cp.isCompaction !== false;
    const speed = resolveRequestSpeed({ outputTokens: cp.outputTokens, durationMs: cp.durationMs });
    const inputTokens = cp.inputTokens || 0;
    const cacheReadTokens = cp.cacheReadTokens || 0;
    const outputTokens = cp.outputTokens || 0;
    const totalIn = inputTokens + cacheReadTokens;
    return {
      stepIndex: cp.stepIndex,
      id: cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs || 0}`,
      conversationId,
      timestampMs: cp.timestampMs ?? null,
      model: cp.modelName,
      role: isCompaction ? 'compaction' : 'checkpoint',
      kind: isCompaction ? 'compaction' : 'checkpoint',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
      thinkingTokens: cp.thinkingTokens || 0,
      responseTokens: cp.responseTokens || 0,
      ttftMs: null,
      streamingMs: null,
      durationMs: speed.durationMs,
      tpsDurationMs: speed.tpsDurationMs,
      tps: speed.tps,
      wholeTps: speed.wholeTps,
      tpsMode: speed.tpsMode,
      error: '',
      status: outputTokens > 0 ? 'success' : 'recorded',
      retries: 0,
      retryErrors: []
    };
  });

  if (!checkpointEvents.length) return genEvents;
  return genEvents.concat(checkpointEvents).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
}

function buildModelBreakdown(requests = []) {
  const nonAux = requests.filter(r => r && !isAuxiliaryRequest(r));
  const groups = new Map();
  for (const r of nonAux) {
    const rawModel = typeof r.model === 'string' ? r.model.trim() : '';
    if (!rawModel) continue;
    const id = modelIdentity(rawModel).id || rawModel.toLowerCase();
    let entry = groups.get(id);
    if (!entry) {
      entry = {
        id,
        modelName: rawModel,
        shortName: shortModelName(rawModel),
        requests: [],
        requestCount: 0,
        totalTokens: 0,
        streamOut: 0,
        streamDur: 0,
        wholeOut: 0,
        wholeDur: 0,
        tpsSum: 0,
        tpsCount: 0
      };
      groups.set(id, entry);
    }
    entry.modelName = rawModel;
    entry.requests.push(r);
    entry.requestCount++;
    entry.totalTokens += number(r.inputTokens) + number(r.cacheReadTokens) + number(r.outputTokens);
    const outTok = number(r.outputTokens);
    if (outTok > 0) {
      const fullDuration = Number.isFinite(r.durationMs) && r.durationMs > 0 ? r.durationMs : null;
      const streamMode = r.tpsMode === 'stream';
      const bufferedTail = streamMode && isBufferedTailFlush(outTok, r.streamingMs, fullDuration);
      const isStream = streamMode && !bufferedTail;
      const dur = bufferedTail ? fullDuration : (r.tpsDurationMs > 0 ? r.tpsDurationMs : fullDuration);
      if (dur > 0) {
        if (isStream) { entry.streamOut += outTok; entry.streamDur += dur; }
        else { entry.wholeOut += outTok; entry.wholeDur += dur; }
      }
    }
    if (Number.isFinite(r.tps) && r.tps > 0) {
      entry.tpsSum += r.tps;
      entry.tpsCount++;
    }
  }
  if (groups.size <= 1) return [];
  return [...groups.values()]
    .map(entry => {
      const weightedDur = entry.streamDur > 0 ? entry.streamDur : entry.wholeDur;
      const weightedOut = entry.streamDur > 0 ? entry.streamOut : entry.wholeOut;
      const avgTps = weightedDur > 0
        ? Number((weightedOut * 1000 / weightedDur).toFixed(1))
        : (entry.tpsCount > 0 ? Number((entry.tpsSum / entry.tpsCount).toFixed(1)) : null);
      const respSummary = summarizeResponseModels(entry.requests);
      return {
        id: entry.id,
        modelName: entry.modelName,
        shortName: entry.shortName,
        ...(respSummary.models.length ? { responseModels: respSummary.models } : {}),
        requestCount: entry.requestCount,
        totalTokens: entry.totalTokens,
        avgTps,
        costUsd: estimateRequestsCostUsd(entry.requests)
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount);
}

export function parseTurnToolDetails(conversationId, stepIndexStart, { appDataDir, transcriptSteps } = {}) {
  if (!isValidConversationId(conversationId)) {
    throw Object.assign(new Error('无效的会话 ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  if (!Number.isInteger(stepIndexStart) || stepIndexStart < 0) {
    throw Object.assign(new Error('无效的轮次起始索引'), { code: 'INVALID_STEP_INDEX' });
  }
  const dir = appDataDir || getAppDataDir();
  const records = Array.isArray(transcriptSteps)
    ? transcriptSteps
    : parseTranscriptLines(readJsonlLines(transcriptPath(conversationId, dir)));
  const steps = resolveActiveTranscriptSteps(records, (step, previous) => {
    const startsTurn = step.type === 'USER_INPUT' && !INTERRUPTED_STREAM_RE.test(step.content || '');
    const inTurn = startsTurn ? step.step_index === stepIndexStart : Boolean(previous?.record);
    return inTurn ? { step_index: step.step_index, record: step } : { step_index: step.step_index };
  });
  const turnSteps = steps.filter(s => s.record).map(s => s.record);
  const toolCallOwnerStepIndices = turnSteps
    .filter(s => s.type === 'PLANNER_RESPONSE' && Array.isArray(s.tool_calls) && s.tool_calls.length > 0 && isStepIndex(s.step_index))
    .map(s => s.step_index);
  if (!toolCallOwnerStepIndices.length) {
    return { ok: true, conversationId, stepIndexStart, toolCount: 0, toolGroups: [] };
  }
  const database = readDatabase(dir, conversationId, { toolCallOwnerStepIndices });
  const toolCalls = [];
  for (let i = 0; i < turnSteps.length; i++) {
    const step = turnSteps[i];
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const results = toolResultsAfter(turnSteps, i, calls.length);
    for (let c = 0; c < calls.length; c++) {
      const timing = buildToolCallTiming(results[c], database, step.step_index, c, calls[c]);
      toolCalls.push(buildToolCallRecord(step.step_index, c, calls[c], timing, { includeOutputPreview: true }));
    }
  }
  return {
    ok: true,
    conversationId,
    stepIndexStart,
    toolCount: toolCalls.length,
    toolGroups: groupToolCalls(toolCalls)
  };
}

export function parseSubagentSummary(conversationId, { appDataDir, database: injectedDb } = {}) {
  if (!isValidConversationId(conversationId)) return null;
  const dir = appDataDir || getAppDataDir();
  const database = injectedDb !== undefined ? injectedDb : readDatabase(dir, conversationId);
  if (!database) return null;

  const generations = database.generations || [];
  const requests = buildRequestEvents(database, conversationId);
  const latestGen = contextGenerations(generations).at(-1);
  const latestIn = (latestGen?.inputTokens || 0) + (latestGen?.cacheReadTokens || 0);
  const context = contextSnapshot(
    latestGen,
    latestIn,
    database.latestCheckpoint || null,
    priorContextCapacity(latestGen, generations)
  );

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  for (const r of requests) {
    inputTokens += number(r.inputTokens);
    cacheReadTokens += number(r.cacheReadTokens);
    outputTokens += number(r.outputTokens);
    thinkingTokens += number(r.thinkingTokens);
  }
  const totalIn = inputTokens + cacheReadTokens;
  const totalTokens = totalIn + outputTokens;

  const decodeRequests = requests.filter(r => !isAuxiliaryRequest(r));
  const requestsByModel = new Map();
  for (const r of decodeRequests) {
    const id = modelIdentity(r.model).id || '__unknown__';
    if (!requestsByModel.has(id)) requestsByModel.set(id, []);
    requestsByModel.get(id).push(r);
  }
  let sampledOutput = 0;
  let sampledDuration = 0;
  for (const group of requestsByModel.values()) {
    const { output, duration } = summarizeRequestSpeed(group);
    sampledOutput += output;
    sampledDuration += duration;
  }
  const tps = sampledDuration > 0 ? Number((sampledOutput * 1000 / sampledDuration).toFixed(1)) : null;

  const costUsd = requests.length ? estimateRequestsCostUsd(requests) : null;
  const cacheSavingsUsd = requests.length ? estimateCacheSavingsUsd(requests) : 0;
  const modelName = latestGen?.modelName || requests.at(-1)?.model || 'Unknown';

  return {
    conversationId,
    modelName,
    shortModel: shortModelName(modelName),
    meta: database.trajectoryMeta || null,
    contextWindow: {
      usedTokens: context.usedTokens ?? 0,
      maxTokens: context.maxTokens ?? null,
      usedPercent: context.usedPercent ?? null,
      compactions: context.compactions ?? 0,
      compactedPending: Boolean(context.compactedPending)
    },
    telemetry: {
      requestCount: requests.length,
      totalTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
      tps
    },
    costUsd,
    cacheSavingsUsd,
    requests
  };
}

export function getCachedSubagentSummary(conversationId, { appDataDir = getAppDataDir(), force = false } = {}) {
  if (!isValidConversationId(conversationId)) return null;
  const stamp = databaseFilesStamp(appDataDir, conversationId);
  const key = `${appDataDir}\0${conversationId}`;
  const cached = subagentSummaryCache.get(key);
  if (!force && stamp && cached?.stamp === stamp) {
    subagentSummaryCache.delete(key);
    subagentSummaryCache.set(key, cached);
    return cached.summary;
  }
  const summary = parseSubagentSummary(conversationId, { appDataDir });
  if (stamp !== null && summary) {
    subagentSummaryCache.delete(key);
    if (subagentSummaryCache.size >= SUBAGENT_SUMMARY_CACHE_LIMIT) {
      subagentSummaryCache.delete(subagentSummaryCache.keys().next().value);
    }
    subagentSummaryCache.set(key, { stamp, summary });
  }
  return summary;
}

export function rollupSubagentUsage(parsed, { appDataDir, descendants, subagentSummaries } = {}) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const mainCostUsd = parsed.costUsd ?? null;
  const mainCacheSavingsUsd = Number.isFinite(parsed.cacheSavingsUsd) ? parsed.cacheSavingsUsd : 0;
  const tree = Array.isArray(descendants)
    ? descendants
    : (appDataDir ? discoverDescendantConversations(appDataDir, parsed.conversationId, { seedSubagentRefs: parsed.subagentRefs }) : []);

  if (!tree.length) {
    parsed.mainCostUsd = mainCostUsd;
    parsed.subagentCostUsd = null;
    parsed.mainCacheSavingsUsd = mainCacheSavingsUsd;
    parsed.subagentCacheSavingsUsd = 0;
    parsed.modelBreakdownIncludesSubagents = false;
    parsed.subagents = [];
    if (parsed.telemetry) {
      parsed.telemetry.mainCostUsd = mainCostUsd;
      parsed.telemetry.subagentCostUsd = null;
      parsed.telemetry.mainCacheSavingsUsd = mainCacheSavingsUsd;
      parsed.telemetry.subagentCacheSavingsUsd = 0;
      parsed.telemetry.subagentCount = 0;
      parsed.telemetry.subagentRequestCount = 0;
      parsed.telemetry.subagentTotalTokens = 0;
      parsed.telemetry.subagentInputTokens = 0;
      parsed.telemetry.subagentCacheReadTokens = 0;
      parsed.telemetry.subagentOutputTokens = 0;
      parsed.telemetry.subagentThinkingTokens = 0;
    }
    return parsed;
  }

  const summaryById = new Map();
  const childrenByParent = new Map();
  for (const node of tree) {
    const summary = subagentSummaries instanceof Map
      ? (subagentSummaries.get(node.id) ?? null)
      : (appDataDir ? getCachedSubagentSummary(node.id, { appDataDir }) : null);
    summaryById.set(node.id, summary);
    const parent = node.parentId || parsed.conversationId;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(node.id);
  }

  const subtreeStats = new Map();
  const computeSubtree = id => {
    if (subtreeStats.has(id)) return subtreeStats.get(id);
    const selfSummary = summaryById.get(id);
    let cost = selfSummary?.costUsd ?? null;
    let count = 0;
    for (const childId of childrenByParent.get(id) || []) {
      const child = computeSubtree(childId);
      cost = sumNullableCost(cost, child.cost);
      count += 1 + child.count;
    }
    const stat = { cost, count };
    subtreeStats.set(id, stat);
    return stat;
  };
  for (const node of tree) computeSubtree(node.id);

  const subagents = [];
  const allSubReqs = [];
  let subagentInputTokens = 0;
  let subagentCacheReadTokens = 0;
  let subagentOutputTokens = 0;
  let subagentThinkingTokens = 0;

  for (const node of tree) {
    const s = summaryById.get(node.id);
    const st = subtreeStats.get(node.id) || { cost: s?.costUsd ?? null, count: 0 };
    const role = node.role || s?.meta?.role || '';
    const typeName = node.typeName || s?.meta?.typeName || '';
    const title = (node.title && node.title !== 'Subagent') ? node.title : (role || typeName || node.title || 'Subagent');
    const createdAtMs = Number.isFinite(node.createdAtMs) ? node.createdAtMs : (s?.meta?.createdAtMs ?? null);
    const modelName = s?.modelName || 'Unknown';
    subagents.push({
      id: node.id,
      parentId: node.parentId || parsed.conversationId,
      depth: Number.isInteger(node.depth) && node.depth > 0 ? node.depth : 1,
      role,
      typeName,
      title,
      createdAtMs,
      modelName,
      shortModel: s?.shortModel || shortModelName(modelName),
      contextWindow: s?.contextWindow || { usedTokens: 0, maxTokens: null, usedPercent: null, compactions: 0, compactedPending: false },
      telemetry: {
        totalTokens: s?.telemetry?.totalTokens ?? 0,
        requestCount: s?.telemetry?.requestCount ?? 0,
        cacheHitPercent: s?.telemetry?.cacheHitPercent ?? null,
        tps: s?.telemetry?.tps ?? null
      },
      costUsd: s?.costUsd ?? null,
      subtreeCostUsd: st.cost,
      subtreeCount: st.count,
      cacheSavingsUsd: s?.cacheSavingsUsd ?? 0
    });
    if (s) {
      subagentInputTokens += number(s.telemetry?.inputTokens);
      subagentCacheReadTokens += number(s.telemetry?.cacheReadTokens);
      subagentOutputTokens += number(s.telemetry?.outputTokens);
      subagentThinkingTokens += number(s.telemetry?.thinkingTokens);
      for (const req of Array.isArray(s.requests) ? s.requests : []) {
        allSubReqs.push({ ...req, _subId: node.id, _fallbackTs: createdAtMs });
      }
    }
  }

  const subagentTotalTokens = subagentInputTokens + subagentCacheReadTokens + subagentOutputTokens;
  const subagentCostUsd = allSubReqs.length ? estimateRequestsCostUsd(allSubReqs) : null;
  const subagentCacheSavingsUsd = allSubReqs.length ? estimateCacheSavingsUsd(allSubReqs) : 0;

  // Attribute each descendant request to parent turn via wall-clock window [turn[i].startedAtMs, turn[i+1].startedAtMs).
  const turns = Array.isArray(parsed.turns) ? parsed.turns : [];
  if (turns.length) {
    const buckets = turns.map(() => ({ reqs: [], subIds: new Set() }));
    const timedTurns = [];
    for (let i = 0; i < turns.length; i++) {
      const startMs = Number.isFinite(turns[i].startedAtMs) ? turns[i].startedAtMs : turns[i].completedAtMs;
      if (Number.isFinite(startMs)) timedTurns.push({ idx: i, startMs });
    }
    for (let j = timedTurns.length - 2; j >= 0; j--) {
      if (timedTurns[j].startMs > timedTurns[j + 1].startMs) {
        timedTurns[j].startMs = timedTurns[j + 1].startMs;
      }
    }
    for (const req of allSubReqs) {
      const ts = Number.isFinite(req.timestampMs) ? req.timestampMs : req._fallbackTs;
      let ownerIdx = turns.length - 1;
      if (timedTurns.length && Number.isFinite(ts)) {
        if (ts < timedTurns[0].startMs) {
          ownerIdx = timedTurns[0].idx;
        } else {
          ownerIdx = timedTurns[0].idx;
          for (let j = 1; j < timedTurns.length; j++) {
            if (ts >= timedTurns[j].startMs) ownerIdx = timedTurns[j].idx;
            else break;
          }
        }
      }
      buckets[ownerIdx].reqs.push(req);
      buckets[ownerIdx].subIds.add(req._subId);
    }

    let runMain = 0;
    let hasMain = false;
    let runSub = 0;
    let hasSub = false;
    let runTotal = 0;
    let hasTotal = false;

    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      const b = buckets[i];
      const subCost = b.reqs.length ? estimateRequestsCostUsd(b.reqs) : null;
      const subSavings = b.reqs.length ? estimateCacheSavingsUsd(b.reqs) : 0;
      let subTok = 0;
      for (const r of b.reqs) {
        subTok += number(r.inputTokens) + number(r.cacheReadTokens) + number(r.outputTokens);
      }
      t.subagentCostUsd = subCost;
      t.subagentCacheSavingsUsd = subSavings;
      t.subagentTokens = subTok;
      t.subagentRequestCount = b.reqs.length;
      t.subagentCount = b.subIds.size;

      if (t.costUsd != null && Number.isFinite(t.costUsd)) {
        runMain += t.costUsd;
        hasMain = true;
      }
      if (subCost != null && Number.isFinite(subCost)) {
        runSub += subCost;
        hasSub = true;
      }
      const turnCombined = sumNullableCost(t.costUsd, subCost);
      if (turnCombined != null && Number.isFinite(turnCombined)) {
        runTotal += turnCombined;
        hasTotal = true;
      }
      t.cumulativeMainCostUsd = hasMain ? runMain : null;
      t.cumulativeSubagentCostUsd = hasSub ? runSub : null;
      t.cumulativeCostUsd = hasTotal ? runTotal : null;
    }
  }

  const combinedCostUsd = sumNullableCost(mainCostUsd, subagentCostUsd);
  const combinedCacheSavingsUsd = mainCacheSavingsUsd + subagentCacheSavingsUsd;
  const mergedModelBreakdown = allSubReqs.length
    ? buildModelBreakdown([...(parsed.requests || []), ...allSubReqs])
    : parsed.modelBreakdown;

  parsed.mainCostUsd = mainCostUsd;
  parsed.subagentCostUsd = subagentCostUsd;
  parsed.costUsd = combinedCostUsd;
  parsed.mainCacheSavingsUsd = mainCacheSavingsUsd;
  parsed.subagentCacheSavingsUsd = subagentCacheSavingsUsd;
  parsed.cacheSavingsUsd = combinedCacheSavingsUsd;
  parsed.modelBreakdown = mergedModelBreakdown;
  parsed.modelBreakdownIncludesSubagents = allSubReqs.length > 0;
  parsed.subagents = subagents;

  if (parsed.telemetry) {
    parsed.telemetry.costUsd = combinedCostUsd;
    parsed.telemetry.mainCostUsd = mainCostUsd;
    parsed.telemetry.subagentCostUsd = subagentCostUsd;
    parsed.telemetry.cacheSavingsUsd = combinedCacheSavingsUsd;
    parsed.telemetry.mainCacheSavingsUsd = mainCacheSavingsUsd;
    parsed.telemetry.subagentCacheSavingsUsd = subagentCacheSavingsUsd;
    parsed.telemetry.subagentCount = tree.length;
    parsed.telemetry.subagentRequestCount = allSubReqs.length;
    parsed.telemetry.subagentTotalTokens = subagentTotalTokens;
    parsed.telemetry.subagentInputTokens = subagentInputTokens;
    parsed.telemetry.subagentCacheReadTokens = subagentCacheReadTokens;
    parsed.telemetry.subagentOutputTokens = subagentOutputTokens;
    parsed.telemetry.subagentThinkingTokens = subagentThinkingTokens;
  }

  return parsed;
}

export function parseSessionData(conversationId, { appDataDir, transcriptSteps, database: injectedDb, includeToolDetails = false, includeSubagents = true, descendants, subagentSummaries } = {}) {
  if (!isValidConversationId(conversationId)) return null;
  const dir = appDataDir || getAppDataDir();
  const steps = Array.isArray(transcriptSteps)
    ? resolveActiveTranscriptSteps(transcriptSteps)
    : resolveActiveTranscriptSteps(parseTranscriptLines(readJsonlLines(transcriptPath(conversationId, dir))));
  const toolCallOwnerStepIndices = steps
    .filter(s => s.type === 'PLANNER_RESPONSE' && Array.isArray(s.tool_calls) && s.tool_calls.length > 0 && isStepIndex(s.step_index))
    .map(s => s.step_index);
  const database = injectedDb !== undefined
    ? injectedDb
    : readDatabase(dir, conversationId, { toolCallOwnerStepIndices });
  if (!steps.length && !database) return null;

  const generations = database?.generations || [];
  const turns = [];
  let turn = null;
  let modelName = '';
  let latestInput = 0;
  let latestCache = 0;
  let latestOutput = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let orphanToolCount = 0;
  let modelTimeMs = 0;
  let timedOutputTokens = 0;
  let generationTimeMs = 0;
  const ttfts = [];
  const toolIntervals = [];
  const subagentRefs = [];
  const seenSubagents = new Set();

  const unquoteArg = value => {
    if (typeof value === 'string' && value.startsWith('"')) {
      try { return JSON.parse(value); } catch {}
    }
    return value;
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const timing = database?.times?.get(step.step_index);
    const createdMs = timing?.createdMs ?? (step.created_at ? Date.parse(step.created_at) : null);
    const completedMs = timing?.completedMs ?? timing?.finishedMs ?? null;

    if (step.type === 'USER_INPUT') {
      if (INTERRUPTED_STREAM_RE.test(step.content || '')) continue;
      const selected = (step.content || '').match(/changed setting `Model Selection` from .*? to ([^\r\n<>]+?)\.(?=\s|<|$)/);
      if (selected) modelName = selected[1].trim();
      turn = {
        turnNumber: turns.length + 1,
        stepIndexStart: step.step_index,
        stepIndexEnd: step.step_index,
        startedAtMs: createdMs,
        startedAtIso: iso(createdMs),
        completedAtMs: null,
        completedAtIso: null,
        durationMs: null,
        workedDurationMs: null,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        stepCount: 0,
        toolCallCount: 0,
        toolCalls: [],
        toolGroups: [],
        status: 'running',
        _selectedModel: modelName
      };
      turns.push(turn);
      continue;
    }

    if (turn) {
      turn.stepCount++;
      turn.stepIndexEnd = step.step_index;
      if (['PLANNER_RESPONSE', 'GENERIC', 'ERROR_MESSAGE'].includes(step.type) && Number.isFinite(completedMs) && completedMs > (turn.completedAtMs || 0)) {
        turn.completedAtMs = completedMs;
      }
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (turn) {
        turn.status = 'running';
        if (step.model) turn._stepModel = step.model;
      }
      const input = number(step.input_tokens);
      const cached = number(step.cache_read_tokens);
      const output = number(step.output_tokens);
      totalInput += input;
      totalCache += cached;
      totalOutput += output;
      if (turn) {
        turn.inputTokens += input;
        turn.cacheReadTokens += cached;
        turn.outputTokens += output;
      }
      if (input + cached + output) {
        latestInput = input;
        latestCache = cached;
        latestOutput = output;
      }
      const dur = elapsed(createdMs, timing?.finishedMs ?? timing?.completedMs);
      const ttft = elapsed(createdMs, timing?.viewableMs);
      if (output > 0) {
        modelTimeMs += dur ?? 0;
        const streamMs = elapsed(timing?.viewableMs, timing?.finishedMs);
        if (streamMs > 0) {
          timedOutputTokens += output;
          generationTimeMs += streamMs;
          if (ttft !== null) ttfts.push(ttft);
        }
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const results = toolResultsAfter(steps, i, calls.length);
      for (let c = 0; c < calls.length; c++) {
        const call = calls[c];
        const toolName = String(call?.name || '');
        if (/(?:^|:)invoke_subagent$/.test(toolName)) {
          const resContent = String(results[c]?.content || '');
          const idMatch = resContent.match(/"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_~-]{0,127})"/);
          const subId = idMatch?.[1] || '';
          if (subId && subId !== conversationId && isValidConversationId(subId) && !seenSubagents.has(subId)) {
            seenSubagents.add(subId);
            const role = String(unquoteArg(call?.args?.Role) || '').trim();
            const typeName = String(unquoteArg(call?.args?.TypeName) || '').trim();
            subagentRefs.push({
              id: subId,
              role,
              typeName,
              title: role || typeName || 'Subagent',
              createdAtMs: Number.isFinite(createdMs) ? createdMs : null
            });
          }
        }
        const toolTiming = buildToolCallTiming(results[c], database, step.step_index, c, call);
        if (toolTiming.durationMs !== null) toolIntervals.push([toolTiming.start, toolTiming.end]);
        if (turn) {
          turn.toolCallCount++;
          if (Number.isFinite(toolTiming.end) && toolTiming.end > (turn.completedAtMs || 0)) {
            turn.completedAtMs = toolTiming.end;
          }
          if (includeToolDetails) {
            turn.toolCalls.push(buildToolCallRecord(step.step_index, c, calls[c], toolTiming, { includeOutputPreview: true }));
          }
        } else {
          orphanToolCount++;
        }
      }
      const terminalUserToolDone = calls.length > 0 && calls.every((call, c) => {
        const toolName = String(call?.name || '').replace(/^[^:]+:/, '');
        if (toolName !== 'notify_user') return false;
        if (call?.args?.BlockedOnUser === false || call?.args?.BlockedOnUser === 'false') return false;
        const res = results[c];
        return res?.type === 'GENERIC';
      });
      if (turn && ((!calls.length && step.content) || terminalUserToolDone)) turn.status = 'complete';
    }

    if (turn && step.type === 'ERROR_MESSAGE') {
      turn.status = 'error';
    }
  }

  // Map generations to turns via binary search on stepIndexStart..stepIndexEnd.
  const generationsByTurn = new Map();
  const generationOwners = new Map();
  const ownerOf = index => {
    if (!Number.isInteger(index)) return -1;
    let lo = 0;
    let hi = turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (turns[mid].stepIndexEnd < index) lo = mid + 1;
      else hi = mid;
    }
    return turns[lo]?.stepIndexStart <= index ? lo : -1;
  };
  for (const g of generations) {
    let owner = -1;
    for (const index of g.stepIndices || []) {
      const candidate = ownerOf(index);
      if (candidate >= 0 && (owner < 0 || candidate < owner)) owner = candidate;
    }
    if (owner < 0) continue;
    const ownerTurn = turns[owner];
    generationOwners.set(g, ownerTurn.stepIndexStart);
    if (!generationsByTurn.has(ownerTurn)) generationsByTurn.set(ownerTurn, []);
    generationsByTurn.get(ownerTurn).push(g);
  }

  const checkpointsByTurn = new Map();
  for (const cp of database?.checkpointRequests || []) {
    const owner = ownerOf(cp.stepIndex);
    const ownerTurn = turns[owner];
    if (!ownerTurn || generationsByTurn.has(ownerTurn) || ownerTurn.inputTokens || ownerTurn.cacheReadTokens || ownerTurn.outputTokens || ownerTurn.toolCallCount) continue;
    if (!checkpointsByTurn.has(ownerTurn)) checkpointsByTurn.set(ownerTurn, []);
    checkpointsByTurn.get(ownerTurn).push(cp);
  }

  const generationSpeeds = new Map();
  const requests = buildRequestEvents(database, conversationId, generationOwners, generationSpeeds);

  let precedingModel = '';
  for (const t of turns) {
    const turnGens = generationsByTurn.get(t) || [];
    const checkpoints = checkpointsByTurn.get(t) || [];
    const compact = checkpoints.length > 0;
    const usage = compact ? checkpoints : turnGens;
    const fallback = t._selectedModel || precedingModel;
    const rawModels = usage.map(g => g.modelName || (compact ? fallback : '')).filter(Boolean);
    const models = [];
    const shortModels = [];
    const seenShorts = new Set();
    for (const m of rawModels) {
      if (!models.includes(m)) models.push(m);
      const sm = shortModelName(m);
      if (sm && !seenShorts.has(sm)) {
        seenShorts.add(sm);
        shortModels.push(sm);
      }
    }
    const fallbackModel = compact ? fallback : (t._stepModel || t._selectedModel || '');
    t.modelName = rawModels.at(-1) || fallbackModel;
    t.models = models.length ? models : (t.modelName ? [t.modelName] : []);
    t.shortModel = shortModels.length ? shortModels.join(' → ') : (t.modelName ? shortModelName(t.modelName) : '');

    const turnRouting = compact ? { latest: '', models: [], variantSwitched: false } : summarizeResponseModels(turnGens);
    const lastTurnGenWithResp = compact ? null : [...turnGens].reverse().find(g => g.responseModel);
    const turnClass = turnRouting.latest
      ? classifyModelRouting({ model: lastTurnGenWithResp?.modelName || t.modelName, responseModel: turnRouting.latest, modelEnum: lastTurnGenWithResp?.modelEnum })
      : { kind: 'unknown', badge: '' };
    t.latestResponseModel = turnRouting.latest;
    t.responseModels = turnRouting.models;
    t.variantSwitched = turnRouting.variantSwitched;
    t.routingKind = turnClass.kind;
    t.routingBadge = turnClass.badge;
    precedingModel = t._stepModel || precedingModel;

    let genInput = 0;
    let genCache = 0;
    let genOutput = 0;
    let genThinking = 0;
    for (const g of usage) {
      genInput += number(g.inputTokens);
      genCache += number(g.cacheReadTokens);
      genOutput += number(g.outputTokens);
      genThinking += number(g.thinkingTokens);
    }
    if (!compact && (!turnGens.length || (genInput + genCache + genOutput === 0 && (t.inputTokens + t.cacheReadTokens + t.outputTokens > 0)))) {
      genInput = t.inputTokens;
      genCache = t.cacheReadTokens;
      genOutput = t.outputTokens;
    }
    t.inputTokens = genInput;
    t.newInputTokens = genInput;
    t.cacheReadTokens = genCache;
    t.totalInputTokens = genInput + genCache;
    t.outputTokens = genOutput;
    t.thinkingTokens = genThinking;
    t.cacheHitPercent = t.totalInputTokens > 0 ? Number((genCache / t.totalInputTokens * 100).toFixed(1)) : null;
    t.requestCount = turnGens.length;

    let sumOut = 0;
    let sumDur = 0;
    for (const g of turnGens) {
      if (!(g.outputTokens > 0)) continue;
      const dur = generationSpeeds.get(g)?.tpsDurationMs;
      if (dur != null && dur > 0) {
        sumOut += g.outputTokens;
        sumDur += dur;
      }
    }
    t.tps = sumDur > 0 ? Number((sumOut * 1000 / sumDur).toFixed(1)) : null;
    if (compact) {
      t.isCompactionTurn = true;
      t.compactionCount = checkpoints.length;
      const durs = checkpoints.map(cp => cp.durationMs).filter(Number.isFinite);
      t.compactionDurationMs = durs.length ? durs.reduce((s, ms) => s + ms, 0) : null;
      for (const cp of checkpoints) {
        const end = database?.times?.get(cp.stepIndex)?.completedMs ?? database?.times?.get(cp.stepIndex)?.finishedMs;
        if (Number.isFinite(end) && end > (t.completedAtMs ?? -Infinity)) t.completedAtMs = end;
      }
      if (t.status === 'running' && t.completedAtMs != null) t.status = 'complete';
    }
    delete t._stepModel;
    delete t._selectedModel;
  }

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (i < turns.length - 1 && t.status === 'running') t.status = 'stopped';
    t.completedAtIso = iso(t.completedAtMs);
    t.workedDurationMs = elapsed(t.startedAtMs, t.completedAtMs);
    t.durationMs = t.compactionDurationMs ?? t.workedDurationMs;
    t.toolGroups = includeToolDetails ? groupToolCalls(t.toolCalls) : [];
  }

  // Merge overlapping tool intervals.
  let toolTimeMs = 0;
  let interval = null;
  for (const next of toolIntervals.sort((a, b) => a[0] - b[0])) {
    if (!interval || next[0] > interval[1]) {
      if (interval) toolTimeMs += interval[1] - interval[0];
      interval = [...next];
    } else {
      interval[1] = Math.max(interval[1], next[1]);
    }
  }
  if (interval) toolTimeMs += interval[1] - interval[0];

  const latestGen = contextGenerations(generations).at(-1);
  if (latestGen?.modelName) modelName = latestGen.modelName;

  const timedGenerations = generations.filter(g =>
    Number.isFinite(g.ttftMs) || Number.isFinite(g.streamingMs) || generationSpeeds.get(g)?.stepDurationMs
  );
  const bufferedTtfts = [];
  if (timedGenerations.length) {
    modelTimeMs = 0;
    generationTimeMs = 0;
    timedOutputTokens = 0;
    ttfts.length = 0;
    for (const g of timedGenerations) {
      const speed = generationSpeeds.get(g);
      const durationMs = speed?.stepDurationMs ?? (number(g.ttftMs) + number(g.streamingMs));
      modelTimeMs += durationMs;
      const decodeMs = speed?.stepDurationMs ? speed.tpsDurationMs : g.streamingMs;
      if (!(g.outputTokens > 0 && decodeMs > 0)) continue;
      const ttft = speed?.ttftMs ?? g.ttftMs;
      if (!(ttft > 0)) continue;
      const pool = isBufferedTailFlush(g.outputTokens, speed?.streamingMs ?? g.streamingMs, durationMs) ? bufferedTtfts : ttfts;
      pool.push(ttft);
    }
  }
  for (const cp of database?.checkpointRequests || []) {
    modelTimeMs += number(cp.durationMs);
  }

  const context = contextSnapshot(
    latestGen,
    latestInput + latestCache,
    database?.latestCheckpoint || null,
    priorContextCapacity(latestGen, generations)
  );
  const multiModel = modelContexts(generations, database?.checkpointSteps || [], context);

  let reqIn = 0;
  let reqCache = 0;
  let reqOut = 0;
  for (const r of requests) {
    reqIn += number(r.inputTokens);
    reqCache += number(r.cacheReadTokens);
    reqOut += number(r.outputTokens);
  }
  if (reqIn + reqCache + reqOut > 0) {
    totalInput = reqIn;
    totalCache = reqCache;
    totalOutput = reqOut;
  }
  const totalInputAndCache = totalInput + totalCache;

  const decodeRequests = requests.filter(r => !isAuxiliaryRequest(r));
  const speeds = decodeRequests.filter(r => r.outputTokens > 0 && Number.isFinite(r.tps) && r.tps > 0).map(r => r.tps);
  const requestsByModel = new Map();
  for (const r of decodeRequests) {
    const id = modelIdentity(r.model).id || '__unknown__';
    if (!requestsByModel.has(id)) requestsByModel.set(id, []);
    requestsByModel.get(id).push(r);
  }
  let peakTps = null;
  let sampledOutput = 0;
  let sampledDuration = 0;
  for (const group of requestsByModel.values()) {
    const { output, duration, peakTps: groupPeak } = summarizeRequestSpeed(group);
    sampledOutput += output;
    sampledDuration += duration;
    if (groupPeak != null && (peakTps == null || groupPeak > peakTps)) peakTps = groupPeak;
  }
  if (sampledDuration > 0) {
    timedOutputTokens = sampledOutput;
    generationTimeMs = sampledDuration;
  }

  const errorSteps = steps.filter(s => s.type === 'ERROR_MESSAGE');
  const failedReqCount = requests.filter(r => r.error).length;
  const errorCount = Math.max(failedReqCount, errorSteps.length);

  // Compute per-turn and cumulative API-equivalent cost using exact request ownership.
  const indexedRequests = requests
    .map(request => ({
      request,
      index: Object.hasOwn(request, 'turnStepIndexStart') ? request.turnStepIndexStart : request.stepIndex
    }))
    .filter(({ index }) => Number.isInteger(index))
    .sort((a, b) => a.index - b.index);
  let nextReqIdx = 0;
  let runningCostUsd = 0;
  let hasPricedTurn = false;
  for (const t of turns) {
    while (nextReqIdx < indexedRequests.length && indexedRequests[nextReqIdx].index < t.stepIndexStart) nextReqIdx++;
    const isCompactionTurn = t.isCompactionTurn === true && !t.requestCount;
    const turnRequests = [];
    while (nextReqIdx < indexedRequests.length && indexedRequests[nextReqIdx].index <= t.stepIndexEnd) {
      const { request } = indexedRequests[nextReqIdx++];
      if (isAuxiliaryRequest(request) === isCompactionTurn) turnRequests.push(request);
    }
    let turnCostUsd = turnRequests.length ? estimateRequestsCostUsd(turnRequests) : null;
    let turnCacheSavingsUsd = turnRequests.length ? estimateCacheSavingsUsd(turnRequests) : 0;
    if (turnCostUsd == null && !turnRequests.length && t.modelName && (t.newInputTokens + t.cacheReadTokens + t.outputTokens > 0)) {
      const fallbackReq = [{
        model: t.modelName,
        inputTokens: t.newInputTokens,
        cacheReadTokens: t.cacheReadTokens,
        outputTokens: t.outputTokens
      }];
      turnCostUsd = estimateRequestsCostUsd(fallbackReq);
      turnCacheSavingsUsd = estimateCacheSavingsUsd(fallbackReq);
    }
    t.costUsd = turnCostUsd;
    t.cacheSavingsUsd = turnCacheSavingsUsd;
    if (turnCostUsd != null && Number.isFinite(turnCostUsd)) {
      runningCostUsd += turnCostUsd;
      hasPricedTurn = true;
    }
    t.cumulativeCostUsd = hasPricedTurn ? runningCostUsd : null;
  }

  const lastTurnCumulative = turns.length ? turns.at(-1).cumulativeCostUsd : null;
  const sessionCostUsd = requests.length ? estimateRequestsCostUsd(requests) : lastTurnCumulative;
  const sessionCacheSavingsUsd = requests.length
    ? estimateCacheSavingsUsd(requests)
    : turns.reduce((sum, t) => sum + (Number.isFinite(t.cacheSavingsUsd) ? t.cacheSavingsUsd : 0), 0);

  const parsed = {
    conversationId,
    modelName: modelName || 'Unknown',
    costUsd: sessionCostUsd,
    cacheSavingsUsd: sessionCacheSavingsUsd,
    contextWindow: {
      ...context,
      ...multiModel,
      inputTokens: latestGen?.inputTokens ?? latestInput,
      cacheReadTokens: latestGen?.cacheReadTokens ?? latestCache,
      outputTokens: latestGen?.outputTokens ?? latestOutput
    },
    telemetry: {
      turnCount: turns.length,
      stepCount: steps.length,
      modelTimeMs: modelTimeMs || null,
      toolTimeMs: toolIntervals.length ? toolTimeMs : null,
      ...summarizeTtftValues(ttfts, bufferedTtfts),
      tps: generationTimeMs > 0 ? Number((timedOutputTokens * 1000 / generationTimeMs).toFixed(1)) : null,
      peakTps: peakTps == null ? null : Number(peakTps.toFixed(1)),
      latestTps: speeds.at(-1) ?? null,
      requestCount: requests.length,
      errorCount,
      thinkingTokens: requests.reduce((n, r) => n + number(r.thinkingTokens), 0),
      toolCount: turns.reduce((n, t) => n + (t.toolCallCount || t.toolCalls.length), 0) + orphanToolCount,
      totalTokens: totalInputAndCache + totalOutput,
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
      cacheHitPercent: totalInputAndCache > 0 ? Number((totalCache / totalInputAndCache * 100).toFixed(1)) : null,
      costUsd: sessionCostUsd,
      cacheSavingsUsd: sessionCacheSavingsUsd
    },
    modelBreakdown: buildModelBreakdown(requests),
    subagentRefs,
    turns,
    requests
  };

  const shouldDiscover = includeSubagents !== false && (
    Array.isArray(descendants) ||
    subagentSummaries instanceof Map ||
    (injectedDb === undefined && Boolean(appDataDir || !Array.isArray(transcriptSteps)))
  );
  return rollupSubagentUsage(parsed, {
    appDataDir: shouldDiscover ? dir : '',
    descendants: shouldDiscover ? descendants : [],
    subagentSummaries: shouldDiscover ? subagentSummaries : undefined
  });
}

export function compactStateForRenderer(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const turns = Array.isArray(payload.turns)
    ? payload.turns.map(t => {
        const { toolCalls: _tc, toolGroups: _tg, ...rest } = t;
        return { ...rest, toolCallCount: Number.isInteger(t.toolCallCount) ? t.toolCallCount : (t.toolCalls?.length || 0) };
      })
    : [];

  const rawReqs = Array.isArray(payload.requests) ? payload.requests : [];
  let totalRetries = 0;
  let streamStallCount = 0;
  const retryErrors = [];
  const seen = new Set();
  const speedPoints = [];

  for (let i = 0; i < rawReqs.length; i++) {
    const r = rawReqs[i];
    const retries = Number.isInteger(r?.retries) && r.retries > 0 ? r.retries : 0;
    totalRetries += retries;
    for (const rawErr of Array.isArray(r?.retryErrors) ? r.retryErrors : []) {
      const clean = String(rawErr || '').trim().replace(/\s+/g, ' ');
      if (!clean) continue;
      if (isStreamStallError(clean)) streamStallCount++;
      if (!seen.has(clean)) { seen.add(clean); retryErrors.push(clean); }
    }
    if (isStreamStallError(r?.error)) streamStallCount++;
    if (!isAuxiliaryRequest(r) && Number.isFinite(r?.tps) && r.tps > 0) {
      speedPoints.push({
        requestIndex: i + 1,
        model: r.model || '',
        timestampMs: r.timestampMs ?? null,
        cacheHitPercent: r.cacheHitPercent ?? null,
        outputTokens: r.outputTokens ?? 0,
        ttftMs: r.ttftMs ?? null,
        tps: r.tps,
        tpsMode: r.tpsMode || null,
        durationMs: r.durationMs ?? null,
        retries
      });
    }
  }

  return {
    ...payload,
    turns,
    requests: speedPoints.slice(-STATE_RECENT_SPEED_LIMIT),
    requestSummary: {
      totalRetries,
      streamStallCount,
      retryErrorSamples: retryErrors.slice(-3).reverse().map(m => (m.length > 140 ? `${m.slice(0, 139)}…` : m))
    }
  };
}
