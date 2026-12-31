import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import {
  clearDatabaseCaches,
  decodeTrajectoryMetadata,
  discoverDescendantConversations,
  hasSqlite,
  readDatabase,
  readTrajectoryMetadata
} from '../lib/database.mjs';
import {
  clearSubagentSummaryCache,
  compactStateForRenderer,
  conversationTreeFilesStamp,
  parseSessionData,
  rollupSubagentUsage
} from '../lib/session-parser.mjs';
import { startCdpHost } from '../lib/cdp-host.mjs';
import { createSettingsStore, DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { buildRendererSource, loadRendererAssets } from '../lib/renderer-bundle.mjs';
import { renderSidecarHtml } from '../lib/sidecar-ui.mjs';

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

  it('recovers orphaned D2 descendants when intermediate D1 DB is deleted and evicts deleted DB metadata cache', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-orphan-'));
    try {
      clearDatabaseCaches();
      clearSubagentSummaryCache();
      const t0 = 1_750_000_000_000;

      createConvDb(dir, 'orphan-root', {
        meta: { createdAtMs: t0, rootConversationId: 'orphan-root' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 100_000, timestampMs: t0 + 1000 }] // $0.30
      });
      createConvDb(dir, 'intact-d1', {
        meta: { createdAtMs: t0 + 1500, parentConversationId: 'orphan-root', rootConversationId: 'orphan-root', nestingDepth: 1, role: 'Intact D1' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 50_000, timestampMs: t0 + 2000 }]
      });
      // D2 whose parent D1 DB does not exist on disk, plus a D3 child underneath it
      createConvDb(dir, 'orphan-d2', {
        meta: { createdAtMs: t0 + 3000, parentConversationId: 'missing-d1', rootConversationId: 'orphan-root', nestingDepth: 2, role: 'Orphan D2' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 200_000, timestampMs: t0 + 4000 }] // $0.60
      });
      createConvDb(dir, 'orphan-d3', {
        meta: { createdAtMs: t0 + 5000, parentConversationId: 'orphan-d2', rootConversationId: 'orphan-root', nestingDepth: 3, role: 'Orphan D3' },
        requests: [{ modelName: 'Gemini Neon (High)', inputTokens: 100_000, timestampMs: t0 + 6000 }] // $0.30
      });

      const rootTree = discoverDescendantConversations(dir, 'orphan-root');
      assert.deepEqual(rootTree.map(n => [n.id, n.depth]), [
        ['intact-d1', 1],
        ['orphan-d2', 1],
        ['orphan-d3', 2]
      ]);

      // Direct view of intact-d1 must NOT see orphan-d2 or orphan-d3 (different parent, rootConversationId != intact-d1)
      assert.deepEqual(discoverDescendantConversations(dir, 'intact-d1'), []);

      // Direct readTrajectoryMetadata must return null after a DB file is deleted
      assert.equal(readTrajectoryMetadata(dir, 'intact-d1')?.role, 'Intact D1');
      unlinkSync(join(dir, 'conversations', 'intact-d1.db'));
      assert.equal(readTrajectoryMetadata(dir, 'intact-d1'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles non-monotonic turn timestamps and pre-turn-1 clock skew cleanly', () => {
    const t0 = 1_750_000_000_000;
    const parsed = {
      conversationId: 'nm-root',
      costUsd: 0.60,
      cacheSavingsUsd: 0,
      requests: [],
      modelBreakdown: [],
      turns: [
        { turnNumber: 1, startedAtMs: null, completedAtMs: t0 + 6000, costUsd: 0.30, cacheSavingsUsd: 0 },
        { turnNumber: 2, startedAtMs: t0 + 5000, completedAtMs: t0 + 10000, costUsd: 0.30, cacheSavingsUsd: 0 }
      ],
      telemetry: {}
    };
    const summaries = new Map([
      ['sub-nm', {
        conversationId: 'sub-nm',
        modelName: 'Gemini Neon (High)',
        shortModel: 'Neon',
        contextWindow: {},
        telemetry: { totalTokens: 200_000, requestCount: 2, inputTokens: 200_000, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0 },
        costUsd: 0.60,
        cacheSavingsUsd: 0,
        requests: [
          { model: 'Gemini Neon (High)', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0, timestampMs: t0 + 4000 }, // before T2 -> T1
          { model: 'Gemini Neon (High)', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0, timestampMs: t0 + 5500 }  // >= T2 start -> T2
        ]
      }]
    ]);
    rollupSubagentUsage(parsed, {
      descendants: [{ id: 'sub-nm', parentId: 'nm-root', depth: 1, createdAtMs: t0 + 4000 }],
      subagentSummaries: summaries
    });
    assert.ok(Math.abs(parsed.turns[0].subagentCostUsd - 0.30) < 1e-9);
    assert.ok(Math.abs(parsed.turns[1].subagentCostUsd - 0.30) < 1e-9);
    assert.ok(Math.abs(parsed.turns[1].cumulativeCostUsd - 1.20) < 1e-9);
  });

  it('renders TurnMeta, ContextDetails (incl. live Redux D2 ordering), SpeedDetails (incl. all-unpriced), and Sidecar KPIs accurately', async () => {
    const assets = loadRendererAssets();

    function makeMiniReact() {
      const Fragment = Symbol('Fragment');
      let currentHooks = null;
      const createElement = (type, props, ...children) => ({
        type,
        props: props || {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
      });
      const renderTree = (vnode, stateBag = new Map(), path = '0') => {
        if (vnode == null || typeof vnode === 'boolean') return null;
        if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode);
        if (Array.isArray(vnode)) return vnode.map((c, i) => renderTree(c, stateBag, `${path}.${i}`));
        if (vnode.type === Fragment) return vnode.children.map((c, i) => renderTree(c, stateBag, `${path}.f${i}`));
        if (typeof vnode.type === 'function') {
          let hookIdx = 0;
          const hooks = stateBag.get(path) || [];
          stateBag.set(path, hooks);
          currentHooks = { hooks, next: () => hookIdx++ };
          const out = vnode.type({ ...vnode.props, children: vnode.children });
          currentHooks = null;
          return renderTree(out, stateBag, `${path}>fn`);
        }
        return {
          tag: vnode.type,
          props: vnode.props,
          children: vnode.children.map((c, i) => renderTree(c, stateBag, `${path}.${i}`)).filter(c => c !== null)
        };
      };
      const React = {
        Fragment,
        createElement,
        useState(init) {
          const h = currentHooks;
          const idx = h ? h.next() : 0;
          if (h && !(idx in h.hooks)) h.hooks[idx] = typeof init === 'function' ? init() : init;
          const val = h ? h.hooks[idx] : (typeof init === 'function' ? init() : init);
          const setVal = v => { if (h) h.hooks[idx] = typeof v === 'function' ? v(h.hooks[idx]) : v; };
          return [val, setVal];
        },
        useEffect(fn) { try { fn(); } catch {} },
        useRef(init) { return { current: init }; },
        useMemo(fn) { return fn(); },
        useCallback(fn) { return fn; },
        useId() { return 'id1'; }
      };
      const mountedRoots = new Map();
      const ReactDOM = {
        createPortal: el => el,
        createRoot(container) {
          const stateBag = new Map();
          return {
            lastVnode: null,
            lastTree: null,
            render(vnode) { this.lastVnode = vnode; this.lastTree = renderTree(vnode, stateBag); mountedRoots.set(container, this); },
            rerender() { if (this.lastVnode) this.lastTree = renderTree(this.lastVnode, stateBag); },
            unmount() { mountedRoots.delete(container); }
          };
        }
      };
      return { React, ReactDOM, mountedRoots };
    }

    const textOf = n => n == null ? '' : typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join('') : (n.children || []).map(textOf).join('');
    const findAll = (n, p, out = []) => {
      if (!n || typeof n === 'string') return out;
      if (Array.isArray(n)) { n.forEach(c => findAll(c, p, out)); return out; }
      if (p(n)) out.push(n);
      (n.children || []).forEach(c => findAll(c, p, out));
      return out;
    };

    class DomNode {
      constructor(tag, attrs = {}) {
        this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = { ...attrs };
        this.dataset = {}; this.style = {}; this.children = []; this.parentElement = null;
        this.isConnected = true; this._text = ''; this.className = '';
      }
      get firstChild() { return this.children[0] || null; }
      get nextSibling() { const i = this.parentElement?.children.indexOf(this) ?? -1; return i >= 0 ? this.parentElement.children[i + 1] || null : null; }
      get textContent() { return this._text || this.children.map(c => c.textContent).join(''); }
      set textContent(v) { this._text = String(v); }
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
      insertBefore(c, ref) { c.parentElement = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c; }
      remove() { if (this.parentElement) { const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; } this.isConnected = false; }
      getAttribute(k) { return this.attrs[k] ?? null; }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      removeAttribute(k) { delete this.attrs[k]; }
      closest(sel) { let c = this; while (c) { if (sel === '.surface-composer-card' && c.className.includes('surface-composer-card')) return c; if (sel === '[data-agy-qt-root]' && c.dataset.agyQtRoot) return c; c = c.parentElement; } return null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of n.children) {
            if (sel === '[data-testid="model-selector-trigger"]' && c.attrs['data-testid'] === 'model-selector-trigger') out.push(c);
            if (sel === '[data-testid="agent-response"]' && c.attrs['data-testid'] === 'agent-response') out.push(c);
            if ((sel === 'button' || sel.includes('button,[role="button"]')) && c.tagName === 'BUTTON') out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      getBoundingClientRect() { return { left: 10, top: 10, right: 300, bottom: 50, width: 290, height: 40 }; }
    }

    async function mountSession(sessionData, reduxSummaries = {}, initialSettings = {}) {
      const head = new DomNode('head');
      const body = new DomNode('body');
      const card = new DomNode('div'); card.className = 'surface-composer-card';
      const bar = new DomNode('div'); bar.style.display = 'flex';
      const mbtn = new DomNode('button', { 'data-testid': 'model-selector-trigger' }); mbtn.textContent = sessionData.modelName;
      mbtn.__reactFiber$1 = {
        tag: 10,
        memoizedProps: { value: { store: { getState: () => ({ trajectorySummaries: { summaries: reduxSummaries } }), dispatch: () => {}, subscribe: () => () => {} } } }
      };
      bar.appendChild(mbtn); card.appendChild(bar); body.appendChild(card);
      for (const t of sessionData.turns || []) {
        const resp = new DomNode('div', { 'data-testid': 'agent-response' });
        const bodyDiv = new DomNode('div'); bodyDiv.textContent = `Ans ${t.turnNumber}`;
        const actions = new DomNode('div'); actions.appendChild(new DomNode('button', { 'aria-label': 'Copy' }));
        resp.appendChild(bodyDiv); resp.appendChild(actions); body.appendChild(resp);
      }
      const { React, ReactDOM, mountedRoots } = makeMiniReact();
      const win = { location: { pathname: `/c/${sessionData.conversationId}`, origin: 'http://127.0.0.1:1234' }, innerWidth: 1200, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} };
      win.top = win;
      const sandbox = {
        console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
        URL, Promise, Map, Set, WeakMap, Array, Object, Number, String, Boolean, JSON, Math, Date, Symbol, RegExp, Error,
        React, ReactDOM,
        document: { head, body, hidden: false, getElementById: () => null, createElement: tag => new DomNode(tag), querySelectorAll: sel => body.querySelectorAll(sel), querySelector: sel => body.querySelector(sel), addEventListener: () => {}, removeEventListener: () => {} },
        window: win, location: win.location,
        getComputedStyle: el => ({ display: el.style?.display || 'block', borderRadius: '12px' }),
        MutationObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} disconnect() {} },
        __agyQtHost(raw) {
          const req = JSON.parse(raw);
          const reply = req.method === 'session.state' ? { ok: true, data: sessionData } : { ok: true, items: {} };
          queueMicrotask(() => sandbox.__agyQtReceive(req.id, reply));
        }
      };
      sandbox.globalThis = sandbox;
      sandbox.window.document = sandbox.document;
      vm.createContext(sandbox);
      vm.runInContext(buildRendererSource({ origin: 'http://127.0.0.1:1234', settings: { ...DEFAULT_SETTINGS, showCost: true, ...initialSettings }, assets }), sandbox);
      await new Promise(r => setTimeout(r, 80));
      return { sandbox, mountedRoots };
    }

    // 1) Priced session with nested D1/D2 + live Redux D2 under d1-a (must appear BEFORE d1-b!)
    const { sandbox, mountedRoots } = await mountSession({
      conversationId: 'ui-conv',
      modelName: 'Gemini Neon (High)',
      mainCostUsd: 0.70, subagentCostUsd: 12.29, costUsd: 12.99,
      mainCacheSavingsUsd: 0.40, subagentCacheSavingsUsd: 3.10, cacheSavingsUsd: 3.50,
      modelBreakdownIncludesSubagents: true,
      modelBreakdown: [
        { id: 'neon', modelName: 'Gemini Neon (High)', shortName: 'Neon', requestCount: 10, totalTokens: 500_000, avgTps: 60, costUsd: 5.00 },
        { id: 'claude', modelName: 'Claude Opus 4.6 (Thinking)', shortName: 'Opus 4.6', requestCount: 5, totalTokens: 300_000, avgTps: 42, costUsd: 7.99 }
      ],
      contextWindow: { usedTokens: 45_000, maxTokens: 200_000, usedPercent: 22.5, categories: [] },
      telemetry: {
        tps: 65, latestTps: 68, peakTps: 80, cacheHitPercent: 88, inputTokens: 100_000, cacheReadTokens: 400_000, outputTokens: 20_000, thinkingTokens: 5_000,
        requestCount: 4, toolCount: 2, errorCount: 0, subagentCount: 2, subagentRequestCount: 25, subagentTotalTokens: 1_200_000,
        subagentInputTokens: 200_000, subagentCacheReadTokens: 900_000, subagentOutputTokens: 100_000
      },
      subagents: [
        { id: 'd1-a', parentId: 'ui-conv', depth: 1, title: 'Coord A', modelName: 'Gemini Neon (High)', shortModel: 'Neon', contextWindow: { usedTokens: 30_000, maxTokens: 200_000, usedPercent: 15 }, telemetry: { totalTokens: 300_000, requestCount: 5 }, costUsd: 2.00, subtreeCostUsd: 10.00, subtreeCount: 1 },
        { id: 'd1-b', parentId: 'ui-conv', depth: 1, title: 'Coord B', modelName: 'Gemini Neon (High)', shortModel: 'Neon', contextWindow: { usedTokens: 20_000, maxTokens: 200_000, usedPercent: 10 }, telemetry: { totalTokens: 300_000, requestCount: 8 }, costUsd: 10.29, subtreeCostUsd: 10.29, subtreeCount: 0 }
      ],
      turns: [
        { turnNumber: 1, stepIndexStart: 0, status: 'complete', shortModel: 'Neon', modelName: 'Gemini Neon (High)', totalInputTokens: 50_000, newInputTokens: 10_000, cacheReadTokens: 40_000, outputTokens: 2_000, cacheHitPercent: 80, tps: 65, costUsd: 0.12, subagentCostUsd: null, cumulativeCostUsd: 0.12, cumulativeMainCostUsd: 0.12, cumulativeSubagentCostUsd: null, cacheSavingsUsd: 0.10, subagentCacheSavingsUsd: 0 },
        { turnNumber: 2, stepIndexStart: 2, status: 'complete', shortModel: 'Neon', modelName: 'Gemini Neon (High)', totalInputTokens: 200_000, newInputTokens: 40_000, cacheReadTokens: 160_000, outputTokens: 8_000, cacheHitPercent: 80, tps: 68, costUsd: 0.58, subagentCostUsd: 12.29, subagentTokens: 1_200_000, subagentRequestCount: 25, subagentCount: 2, cumulativeCostUsd: 12.99, cumulativeMainCostUsd: 0.70, cumulativeSubagentCostUsd: 12.29, cacheSavingsUsd: 0.30, subagentCacheSavingsUsd: 3.10 }
      ],
      requests: []
    }, {
      'd1-a': { trajectoryMetadata: { parentConversationId: 'ui-conv' }, running: true, stepCount: 5 },
      'd2-live-a2': { trajectoryMetadata: { parentConversationId: 'd1-a', subagentSpec: { role: 'Live Worker A2' } }, running: true, stepCount: 1 },
      'd1-b': { trajectoryMetadata: { parentConversationId: 'ui-conv' }, running: false, stepCount: 8 }
    }, { language: 'zh-CN', currency: 'USD' });

    const turnCostsZh = [...mountedRoots.entries()]
      .filter(([c]) => c.dataset.agyQtRoot === 'turn-meta')
      .map(([, r]) => textOf(findAll(r.lastTree, n => n.props?.['data-testid'] === 'agy-qt-turn-cost')[0]));
    assert.deepEqual(turnCostsZh, ['~$0.12', '~$0.58 + 子 $12.29 (累计 $12.99)']);

    const composerRoot = [...mountedRoots.entries()].find(([c]) => c.dataset.agyQtRoot === 'composer-ring')[1];
    findAll(composerRoot.lastTree, n => n.props?.onClick && findAll(n, x => x.props?.['data-testid'] === 'agy-qt-context-trigger').length > 0)[0].props.onClick({ stopPropagation() {} });
    composerRoot.rerender();
    const subRows = findAll(composerRoot.lastTree, n => String(n.props?.['data-testid'] || '').startsWith('agy-qt-subagent-ctx-'));
    assert.deepEqual(subRows.map(r => [r.props['data-testid'], r.props.style?.paddingLeft ?? 6]), [
      ['agy-qt-subagent-ctx-d1-a', 6],
      ['agy-qt-subagent-ctx-d2-live-a2', 20],
      ['agy-qt-subagent-ctx-d1-b', 6]
    ]);
    assert.match(subRows[0].props['data-qt-tip'], /含下级共 \(1\): \$10\.00/);

    // Switch to EN and verify Option A EN string
    sandbox.__agyQuotaTelemetry.applySettings({ language: 'en' });
    await new Promise(r => setTimeout(r, 40));
    const turnCostsEn = [...mountedRoots.entries()]
      .filter(([c]) => c.dataset.agyQtRoot === 'turn-meta')
      .map(([, r]) => textOf(findAll(r.lastTree, n => n.props?.['data-testid'] === 'agy-qt-turn-cost')[0]));
    assert.deepEqual(turnCostsEn, ['~$0.12', '~$0.58 + sub $12.29 (Total $12.99)']);

    // Toggle showCost: false -> cost elements hidden
    sandbox.__agyQuotaTelemetry.applySettings({ showCost: false });
    await new Promise(r => setTimeout(r, 40));
    const hiddenCosts = [...mountedRoots.entries()]
      .filter(([c]) => c.dataset.agyQtRoot === 'turn-meta')
      .flatMap(([, r]) => findAll(r.lastTree, n => n.props?.['data-testid'] === 'agy-qt-turn-cost'));
    assert.equal(hiddenCosts.length, 0);
    sandbox.__agyQuotaTelemetry.dispose();

    // 2) All-unpriced session in SpeedDetails must NOT render an orphaned Main / Subagents (- / -) row
    const unpriced = await mountSession({
      conversationId: 'unpriced-ui',
      modelName: 'Mystery Local',
      mainCostUsd: null, subagentCostUsd: null, costUsd: null, cacheSavingsUsd: 0, subagentCacheSavingsUsd: 0,
      modelBreakdown: [],
      contextWindow: { usedTokens: 10_000, maxTokens: 100_000, usedPercent: 10, categories: [] },
      telemetry: { tps: 40, requestCount: 1, subagentCount: 1, subagentRequestCount: 2, subagentTotalTokens: 20_000 },
      subagents: [], turns: [], requests: []
    });
    const uRoot = [...unpriced.mountedRoots.entries()].find(([c]) => c.dataset.agyQtRoot === 'composer-ring')[1];
    findAll(uRoot.lastTree, n => n.props?.onClick && findAll(n, x => x.props?.['data-testid'] === 'agy-qt-speed-trigger').length > 0)[0].props.onClick({ stopPropagation() {} });
    uRoot.rerender();
    const spdPop = findAll(uRoot.lastTree, n => n.props?.['data-testid'] === 'agy-qt-speed-popover')[0];
    const rowLabels = findAll(spdPop, n => n.props?.className === 'agy-qt-row').map(r => textOf(r.children[0]));
    assert.equal(rowLabels.some(l => /主对话 \/ 子代理|Main \/ Subagents/.test(l)), false);
    unpriced.sandbox.__agyQuotaTelemetry.dispose();

    // 3) Sidecar renderUsage inline script executes cleanly and renders root/subagent KPI splits
    const html = renderSidecarHtml({ version: '1.3.0' });
    const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(inlineScript);
    class SidecarEl {
      constructor(tag) { this.tag = tag; this.className = ''; this.style = {}; this.children = []; this.title = ''; this._text = ''; this.value = ''; }
      get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
      set textContent(v) { this._text = String(v); this.children = []; }
      append(...nodes) { for (const n of nodes) this.children.push(typeof n === 'string' ? { textContent: n } : n); }
      getAttribute() { return null; }
      addEventListener() {}
    }
    const ids = ['langSel', 'dot', 'statusText', 'metaGrid', 'missingHint', 'usageRange', 'usageRefreshBtn', 'usagePeriod', 'usageKpis', 'usagePoolsWrap', 'usagePools', 'usageModelsWrap', 'usageModels'];
    const byId = Object.fromEntries(ids.map(id => [id, new SidecarEl('div')]));
    byId.usageRange.value = '7d';
    const sidecarSandbox = {
      console, URLSearchParams, Date, Math, Number, String, Array, Object, Boolean, JSON, encodeURIComponent,
      location: { search: '' }, window: {}, setInterval: () => 0,
      document: { hidden: false, getElementById: id => byId[id] || null, querySelectorAll: () => [], createElement: tag => new SidecarEl(tag), createTextNode: t => ({ textContent: String(t) }) },
      fetch: async p => ({
        json: async () => p.startsWith('/api/usage')
          ? { ok: true, usage: { startMs: Date.now() - 86_400_000, status: 'rolling', conversationCount: 10, rootConversationCount: 3, subagentConversationCount: 7, requestCount: 50, totalTokens: 5_000_000, rootTotalTokens: 1_500_000, subagentTotalTokens: 3_500_000, outputTokens: 100_000, cacheHitPercent: 90, costUsd: 12.50, rootCostUsd: 2.50, subagentCostUsd: 10.00, cacheSavingsUsd: 5.00, pools: [], models: [], scanMs: 12 } }
          : { connected: true, settings: { language: 'zh-CN', currency: 'USD', tokenUnit: 'compact' } }
      })
    };
    vm.createContext(sidecarSandbox);
    vm.runInContext(inlineScript, sidecarSandbox);
    await new Promise(r => setTimeout(r, 40));
    const kpiTexts = byId.usageKpis.children.map(box => box.children.map(c => c.textContent));
    assert.ok(kpiTexts[0].includes('主 $2.50 · 子 $10.00'));
    assert.ok(kpiTexts[1].includes('主 1.50M · 子 3.50M'));
    assert.ok(kpiTexts[2].includes('主 3 + 子 7'));
    assert.ok(byId.usageKpis.children[0].title.includes('\n'));
  });
});
