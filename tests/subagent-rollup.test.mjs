import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import {
  clearDatabaseCaches,
  decodeTrajectoryMetadata,
  discoverDescendantConversations,
  hasSqlite,
  readDatabase
} from '../lib/database.mjs';
import {
  clearSubagentSummaryCache,
  compactStateForRenderer,
  conversationTreeFilesStamp,
  parseSessionData
} from '../lib/session-parser.mjs';
import { startCdpHost } from '../lib/cdp-host.mjs';
import { createSettingsStore } from '../lib/settings.mjs';

function encodeVarint(val) {
  let n = BigInt(val);
  if (n < 0n) n = (1n << 64n) + n;
  const bytes = [];
  do {
    let b = Number(n & 127n);
    n >>= 7n;
    if (n > 0n) b |= 128;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function fieldVarint(num, val) {
  return Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)]);
}

function fieldBytes(num, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(data.length), data]);
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms - sec * 1000) * 1e6);
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)]);
}

function encodeTrajectoryMeta({ createdAtMs, parentConversationId = '', rootConversationId = '', nestingDepth = 0, role = '', typeName = '' }) {
  const parts = [];
  if (Number.isFinite(createdAtMs)) parts.push(fieldBytes(2, encodeTimestamp(createdAtMs)));
  if (parentConversationId) parts.push(fieldBytes(5, parentConversationId));
  if (rootConversationId) parts.push(fieldBytes(6, rootConversationId));
  if (role || typeName) {
    const spec = [];
    if (typeName) spec.push(fieldBytes(1, typeName));
    if (role) spec.push(fieldBytes(2, role));
    parts.push(fieldBytes(8, Buffer.concat(spec)));
  }
  if (nestingDepth > 0) parts.push(fieldVarint(17, nestingDepth));
  return Buffer.concat(parts);
}

function encodeGenBlob({ modelName, inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, stepIndex = 1, usedTokens = 10000, maxTokens = 200000, ttftMs = 400, streamingMs = 2000 }) {
  const usageParts = [];
  if (inputTokens) usageParts.push(fieldVarint(2, inputTokens));
  if (outputTokens) usageParts.push(fieldVarint(3, outputTokens));
  if (cacheReadTokens) usageParts.push(fieldVarint(5, cacheReadTokens));
  if (thinkingTokens) usageParts.push(fieldVarint(9, thinkingTokens));
  const context = Buffer.concat([fieldVarint(1, usedTokens), fieldVarint(4, maxTokens)]);
  const chat = Buffer.concat([
    fieldBytes(4, Buffer.concat(usageParts)),
    fieldBytes(9, fieldBytes(10, context)),
    fieldBytes(11, encodeTimestamp(ttftMs)),
    fieldBytes(12, encodeTimestamp(streamingMs)),
    fieldBytes(21, modelName)
  ]);
  return Buffer.concat([fieldBytes(1, chat), fieldVarint(2, stepIndex)]);
}

function encodeStepMeta(createdMs, finishedMs = createdMs + 2400) {
  return Buffer.concat([
    fieldBytes(1, encodeTimestamp(createdMs)),
    fieldBytes(6, encodeTimestamp(createdMs + 400)),
    fieldBytes(7, encodeTimestamp(finishedMs)),
    fieldBytes(8, encodeTimestamp(finishedMs))
  ]);
}

function createConvDb(dir, convId, { meta, requests = [], walOnly = false } = {}) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const dbPath = join(dir, 'conversations', `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  if (walOnly) {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);
  if (meta) {
    db.prepare('INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', encodeTrajectoryMeta(meta));
  }
  requests.forEach((req, idx) => {
    const stepIndex = req.stepIndex ?? (idx + 1);
    db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, encodeGenBlob({ ...req, stepIndex }));
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      stepIndex,
      15,
      3,
      encodeStepMeta(req.timestampMs, req.timestampMs + (req.durationMs ?? 2400)),
      null
    );
  });
  if (walOnly) {
    // Keep handle open so SQLite does not auto-checkpoint WAL on close; caller closes in finally.
    return db;
  }
  db.close();
  return null;
}

function writeTranscript(dir, convId, steps) {
  const logDir = join(dir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
}

describe('subagent lineage discovery & recursive cost rollup', { skip: !hasSqlite }, () => {
  it('decodes trajectory_metadata_blob and rolls up nested D1/D2 trees with conservation and direct-D1 isolation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-tree-'));
    try {
      clearDatabaseCaches();
      clearSubagentSummaryCache();
      const t0 = 1_750_000_000_000;

      // Root conversation: 2 turns, Gemini Neon ($3/1M in, $0.15/1M cache, $15/1M out)
      // Turn 1: 100k in ($0.30) + 200k cache ($0.03) + 10k out ($0.15) = $0.48
      // Turn 2: 50k in ($0.15) + 0 cache + 10k out ($0.15) = $0.30
      createConvDb(dir, 'root-conv', {
        meta: { createdAtMs: t0, rootConversationId: 'root-conv', nestingDepth: 0 },
        requests: [
          { modelName: 'Gemini Neon (High)', inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 10_000, stepIndex: 1, timestampMs: t0 + 1000, ttftMs: 500, streamingMs: 1000 },
          { modelName: 'Gemini Neon (High)', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 10_000, stepIndex: 3, timestampMs: t0 + 61_000, ttftMs: 500, streamingMs: 1000 }
        ]
      });
      writeTranscript(dir, 'root-conv', [
        { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done 1', created_at: new Date(t0 + 1000).toISOString() },
        { step_index: 2, type: 'USER_INPUT', content: 'Turn 2', created_at: new Date(t0 + 60_000).toISOString() },
        { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Done 2', created_at: new Date(t0 + 61_000).toISOString() }
      ]);

      // D1a spawned during Turn 1: Gemini Neon, 100k in + 20k out = $0.60
      createConvDb(dir, 'd1-alpha', {
        meta: { createdAtMs: t0 + 2000, parentConversationId: 'root-conv', rootConversationId: 'root-conv', nestingDepth: 1, role: 'Coordinator Alpha', typeName: 'DeepCoder' },
        requests: [
          { modelName: 'Gemini Neon (High)', inputTokens: 100_000, outputTokens: 20_000, timestampMs: t0 + 3000, streamingMs: 1000 }
        ]
      });

      // D2a under D1a during Turn 1: Claude Opus 4.6 ($5/1M in, $0.5/1M cache, $25/1M out) -> 200k in ($1.00) + 40k out ($1.00) = $2.00
      createConvDb(dir, 'd2-worker-a', {
        meta: { createdAtMs: t0 + 4000, parentConversationId: 'd1-alpha', rootConversationId: 'root-conv', nestingDepth: 2, role: 'Worker A', typeName: 'DeepCoderWorkerL0' },
        requests: [
          { modelName: 'Claude Opus 4.6 (Thinking)', inputTokens: 200_000, outputTokens: 40_000, timestampMs: t0 + 5000, streamingMs: 2000 }
        ]
      });

      // D2b under D1a during Turn 1: Gemini Hydrogen ($1.5/1M in, $0.075/1M cache, $7.5/1M out) -> 200k in ($0.30) + 20k out ($0.15) = $0.45
      createConvDb(dir, 'd2-worker-b', {
        meta: { createdAtMs: t0 + 6000, parentConversationId: 'd1-alpha', rootConversationId: 'root-conv', nestingDepth: 2, role: 'Worker B', typeName: 'DeepCoderImprovementWorker' },
        requests: [
          { modelName: 'Gemini Hydrogen (High)', inputTokens: 200_000, outputTokens: 20_000, timestampMs: t0 + 7000, streamingMs: 2000 }
        ]
      });

      // D1b spawned during Turn 2: Gemini Neon, 50k in ($0.15) + 10k out ($0.15) = $0.30
      createConvDb(dir, 'd1-beta', {
        meta: { createdAtMs: t0 + 62_000, parentConversationId: 'root-conv', rootConversationId: 'root-conv', nestingDepth: 1, role: 'Reviewer Beta', typeName: 'DeepInvestigator' },
        requests: [
          { modelName: 'Gemini Neon (High)', inputTokens: 50_000, outputTokens: 10_000, timestampMs: t0 + 63_000, streamingMs: 1000 }
        ]
      });

      // Verify trajectoryMeta decoding directly
      const d1Db = readDatabase(dir, 'd1-alpha');
      assert.equal(d1Db.trajectoryMeta.parentConversationId, 'root-conv');
      assert.equal(d1Db.trajectoryMeta.rootConversationId, 'root-conv');
      assert.equal(d1Db.trajectoryMeta.nestingDepth, 1);
      assert.equal(d1Db.trajectoryMeta.role, 'Coordinator Alpha');

      // Verify DFS pre-order from root
      const rootTree = discoverDescendantConversations(dir, 'root-conv');
      assert.deepEqual(rootTree.map(n => [n.id, n.depth]), [
        ['d1-alpha', 1],
        ['d2-worker-a', 2],
        ['d2-worker-b', 2],
        ['d1-beta', 1]
      ]);

      // Verify root session rollup
      const parsed = compactStateForRenderer(parseSessionData('root-conv', { appDataDir: dir }));
      assert.ok(Math.abs(parsed.mainCostUsd - 0.78) < 1e-9);
      assert.ok(Math.abs(parsed.subagentCostUsd - 3.35) < 1e-9); // 0.60 + 2.00 + 0.45 + 0.30
      assert.ok(Math.abs(parsed.costUsd - 4.13) < 1e-9);
      assert.equal(parsed.telemetry.subagentCount, 4);
      assert.equal(parsed.telemetry.subagentRequestCount, 4);
      assert.equal(parsed.telemetry.requestCount, 2); // Main-only requestCount preserved
      assert.equal(parsed.requests.length, 2); // Main-only sparkline preserved

      // Turn 1: main $0.48 + sub ($0.60 + $2.00 + $0.45 = $3.05) -> cum $3.53
      assert.ok(Math.abs(parsed.turns[0].costUsd - 0.48) < 1e-9);
      assert.ok(Math.abs(parsed.turns[0].subagentCostUsd - 3.05) < 1e-9);
      assert.equal(parsed.turns[0].subagentCount, 3);
      assert.ok(Math.abs(parsed.turns[0].cumulativeCostUsd - 3.53) < 1e-9);

      // Turn 2: main $0.30 + sub $0.30 -> cum $4.13
      assert.ok(Math.abs(parsed.turns[1].costUsd - 0.30) < 1e-9);
      assert.ok(Math.abs(parsed.turns[1].subagentCostUsd - 0.30) < 1e-9);
      assert.equal(parsed.turns[1].subagentCount, 1);
      assert.ok(Math.abs(parsed.turns[1].cumulativeCostUsd - 4.13) < 1e-9);

      // Subtree costs on D1a: self $0.60, subtree $3.05, kids=2
      const alphaNode = parsed.subagents.find(s => s.id === 'd1-alpha');
      assert.ok(Math.abs(alphaNode.costUsd - 0.60) < 1e-9);
      assert.ok(Math.abs(alphaNode.subtreeCostUsd - 3.05) < 1e-9);
      assert.equal(alphaNode.subtreeCount, 2);

      // Cross-family merged modelBreakdown: Neon, Claude Opus 4.6, Hydrogen
      assert.equal(parsed.modelBreakdownIncludesSubagents, true);
      assert.equal(parsed.modelBreakdown.length, 3);
      const claudeRow = parsed.modelBreakdown.find(m => /opus 4\.6/i.test(m.modelName));
      assert.ok(claudeRow);
      assert.ok(Math.abs(claudeRow.costUsd - 2.00) < 1e-9);

      // Viewing D1a directly: ONLY D2a & D2b at relative depth 1 (no root, no sibling d1-beta)
      const d1Parsed = parseSessionData('d1-alpha', { appDataDir: dir });
      assert.deepEqual(d1Parsed.subagents.map(s => [s.id, s.depth]), [
        ['d2-worker-a', 1],
        ['d2-worker-b', 1]
      ]);
      assert.ok(Math.abs(d1Parsed.mainCostUsd - 0.60) < 1e-9);
      assert.ok(Math.abs(d1Parsed.subagentCostUsd - 2.45) < 1e-9);
      assert.ok(Math.abs(d1Parsed.costUsd - 3.05) < 1e-9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attributes multi-turn reused subagent requests to the exact wall-clock turn windows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-reuse-'));
    try {
      clearDatabaseCaches();
      clearSubagentSummaryCache();
      const t0 = 1_750_000_000_000;

      // 3 turns: T1 [t0, t0+100s), T2 [t0+100s, t0+200s), T3 [t0+200s, +inf)
      createConvDb(dir, 'reuse-root', {
        meta: { createdAtMs: t0, rootConversationId: 'reuse-root' },
        requests: [
          { modelName: 'Gemini Neon (High)', inputTokens: 100_000, stepIndex: 1, timestampMs: t0 + 1000 }, // $0.30
          { modelName: 'Gemini Neon (High)', inputTokens: 100_000, stepIndex: 3, timestampMs: t0 + 101_000 }, // $0.30
          { modelName: 'Gemini Neon (High)', inputTokens: 100_000, stepIndex: 5, timestampMs: t0 + 201_000 } // $0.30
        ]
      });
      writeTranscript(dir, 'reuse-root', [
        { step_index: 0, type: 'USER_INPUT', content: 'T1', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'A1', created_at: new Date(t0 + 1000).toISOString() },
        { step_index: 2, type: 'USER_INPUT', content: 'T2', created_at: new Date(t0 + 100_000).toISOString() },
        { step_index: 3, type: 'PLANNER_RESPONSE', content: 'A2', created_at: new Date(t0 + 101_000).toISOString() },
        { step_index: 4, type: 'USER_INPUT', content: 'T3', created_at: new Date(t0 + 200_000).toISOString() },
        { step_index: 5, type: 'PLANNER_RESPONSE', content: 'A3', created_at: new Date(t0 + 201_000).toISOString() }
      ]);

      // Single subagent reused in T1 (req at t0+5s: $0.60) and T3 (req at t0+205s: $0.90); idle during T2
      createConvDb(dir, 'reused-sub', {
        meta: { createdAtMs: t0 + 2000, parentConversationId: 'reuse-root', rootConversationId: 'reuse-root', nestingDepth: 1, role: 'Persistent Worker' },
        requests: [
          { modelName: 'Gemini Neon (High)', inputTokens: 200_000, stepIndex: 1, timestampMs: t0 + 5000 }, // $0.60
          { modelName: 'Gemini Neon (High)', inputTokens: 300_000, stepIndex: 2, timestampMs: t0 + 205_000 } // $0.90
        ]
      });

      const parsed = parseSessionData('reuse-root', { appDataDir: dir });
      assert.ok(Math.abs(parsed.turns[0].subagentCostUsd - 0.60) < 1e-9);
      assert.ok(Math.abs(parsed.turns[0].cumulativeCostUsd - 0.90) < 1e-9); // 0.30 + 0.60

      assert.equal(parsed.turns[1].subagentCostUsd, null); // Idle during Turn 2
      assert.ok(Math.abs(parsed.turns[1].cumulativeCostUsd - 1.20) < 1e-9); // 0.90 + 0.30

      assert.ok(Math.abs(parsed.turns[2].subagentCostUsd - 0.90) < 1e-9);
      assert.ok(Math.abs(parsed.turns[2].cumulativeCostUsd - 2.40) < 1e-9); // 1.20 + 0.30 + 0.90
      assert.ok(Math.abs(parsed.costUsd - 2.40) < 1e-9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves strict null safety for unpriced models in main and/or subagents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-unpriced-'));
    try {
      clearDatabaseCaches();
      clearSubagentSummaryCache();
      const t0 = 1_750_000_000_000;

      // Case 1: Unpriced main + priced subagent
      createConvDb(dir, 'unpriced-main', {
        meta: { createdAtMs: t0, rootConversationId: 'unpriced-main' },
        requests: [{ modelName: 'Mystery Unpriced 9B', inputTokens: 50_000, outputTokens: 10_000, timestampMs: t0 + 1000 }]
      });
      writeTranscript(dir, 'unpriced-main', [
        { step_index: 0, type: 'USER_INPUT', content: 'Hi', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Ok', created_at: new Date(t0 + 1000).toISOString() }
      ]);
      createConvDb(dir, 'priced-sub', {
        meta: { createdAtMs: t0 + 2000, parentConversationId: 'unpriced-main', rootConversationId: 'unpriced-main', nestingDepth: 1, role: 'Priced Sub' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 100_000, timestampMs: t0 + 3000 }] // $0.30
      });

      const res1 = parseSessionData('unpriced-main', { appDataDir: dir });
      assert.equal(res1.mainCostUsd, null);
      assert.ok(Math.abs(res1.subagentCostUsd - 0.30) < 1e-9);
      assert.ok(Math.abs(res1.costUsd - 0.30) < 1e-9);
      assert.equal(res1.turns[0].costUsd, null);
      assert.ok(Math.abs(res1.turns[0].subagentCostUsd - 0.30) < 1e-9);
      assert.ok(Math.abs(res1.turns[0].cumulativeCostUsd - 0.30) < 1e-9);

      // Case 2: Both main and subagent unpriced -> strictly null (never 0)
      createConvDb(dir, 'all-unpriced-root', {
        meta: { createdAtMs: t0, rootConversationId: 'all-unpriced-root' },
        requests: [{ modelName: 'Unknown Local X', inputTokens: 20_000, timestampMs: t0 + 1000 }]
      });
      writeTranscript(dir, 'all-unpriced-root', [
        { step_index: 0, type: 'USER_INPUT', content: 'Hi', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Ok', created_at: new Date(t0 + 1000).toISOString() }
      ]);
      createConvDb(dir, 'all-unpriced-sub', {
        meta: { createdAtMs: t0 + 2000, parentConversationId: 'all-unpriced-root', rootConversationId: 'all-unpriced-root', nestingDepth: 1, role: 'Unpriced Sub' },
        requests: [{ modelName: 'Unknown Local Y', inputTokens: 30_000, timestampMs: t0 + 3000 }]
      });

      const res2 = parseSessionData('all-unpriced-root', { appDataDir: dir });
      assert.equal(res2.mainCostUsd, null);
      assert.equal(res2.subagentCostUsd, null);
      assert.equal(res2.costUsd, null);
      assert.equal(res2.turns[0].costUsd, null);
      assert.equal(res2.turns[0].subagentCostUsd, null);
      assert.equal(res2.turns[0].cumulativeCostUsd, null);
      assert.equal(res2.telemetry.subagentTotalTokens, 30_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers WAL-only new subagent DBs and invalidates parent CDP session cache on live subagent writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-wal-live-'));
    let walDb = null;
    let stopHost = null;
    try {
      clearDatabaseCaches();
      clearSubagentSummaryCache();
      const t0 = 1_750_000_000_000;

      createConvDb(dir, 'live-root', {
        meta: { createdAtMs: t0, rootConversationId: 'live-root' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 100_000, timestampMs: t0 + 1000 }] // $0.30
      });
      writeTranscript(dir, 'live-root', [
        { step_index: 0, type: 'USER_INPUT', content: 'Run worker', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Working', created_at: new Date(t0 + 1000).toISOString() }
      ]);

      // Start CDP host with real parseSessionData (no mock) and portFile pointing to absent file
      const settings = createSettingsStore(dir);
      stopHost = startCdpHost({ settings, portFile: join(dir, 'NoPort'), appDataDir: dir });

      // Initial state before subagent exists
      const r0 = await stopHost.handleRpc('session.state', { conversationId: 'live-root' });
      assert.equal(r0.ok, true);
      assert.ok(Math.abs(r0.data.costUsd - 0.30) < 1e-9);
      assert.equal(r0.data.subagents.length, 0);

      // Spawn a WAL-only subagent DB (uncheckpointed writes sitting in .db-wal!)
      walDb = createConvDb(dir, 'wal-sub-1', {
        walOnly: true,
        meta: { createdAtMs: t0 + 2000, parentConversationId: 'live-root', rootConversationId: 'live-root', nestingDepth: 1, role: 'Live WAL Worker' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 100_000, stepIndex: 1, timestampMs: t0 + 3000 }] // $0.30
      });

      const stamp1 = conversationTreeFilesStamp('live-root', dir);
      assert.match(stamp1, /wal-sub-1/);

      // Parent files did NOT change, yet session.state must invalidate via descendant stamp and pick up WAL subagent!
      const r1 = await stopHost.handleRpc('session.state', { conversationId: 'live-root' });
      assert.equal(r1.ok, true);
      assert.equal(r1.data.subagents.length, 1);
      assert.equal(r1.data.subagents[0].title, 'Live WAL Worker');
      assert.ok(Math.abs(r1.data.subagentCostUsd - 0.30) < 1e-9);
      assert.ok(Math.abs(r1.data.costUsd - 0.60) < 1e-9);

      // Now write a second request into the live WAL subagent without touching live-root!
      walDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        1,
        encodeGenBlob({ modelName: 'Gemini Neon (High)', inputTokens: 200_000, stepIndex: 2 })
      );
      walDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
        2, 15, 3, encodeStepMeta(t0 + 6000), null
      );

      const stamp2 = conversationTreeFilesStamp('live-root', dir);
      assert.notEqual(stamp2, stamp1);

      const r2 = await stopHost.handleRpc('session.state', { conversationId: 'live-root' });
      assert.equal(r2.ok, true);
      assert.ok(Math.abs(r2.data.subagentCostUsd - 0.90) < 1e-9); // 0.30 + 0.60
      assert.ok(Math.abs(r2.data.costUsd - 1.20) < 1e-9);
      assert.equal(r2.data.telemetry.subagentRequestCount, 2);
    } finally {
      if (stopHost) await stopHost();
      try { walDb?.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects corrupt trajectory_metadata_blob safely', () => {
    assert.equal(decodeTrajectoryMetadata(null), null);
    assert.equal(decodeTrajectoryMetadata(Buffer.alloc(0)), null);
    assert.equal(decodeTrajectoryMetadata(Buffer.from([0x00])), null);
  });
});
