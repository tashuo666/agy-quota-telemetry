import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fields, first, milliseconds, nested, string } from '../lib/protobuf.mjs';
import { classifyCheckpoint, decodeGeneration, hasSqlite, readDatabase } from '../lib/database.mjs';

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

describe('protobuf wire reader', () => {
  it('decodes varints, strings, nested messages, and timestamps', () => {
    const inner = Buffer.concat([fieldBytes(1, 'hello'), fieldVarint(2, 42)]);
    const outer = Buffer.concat([
      fieldBytes(1, inner),
      fieldBytes(2, encodeTimestamp(1700000123456))
    ]);
    const map = fields(outer);
    const sub = nested(map, 1);
    assert.equal(string(sub, 1), 'hello');
    assert.equal(first(sub, 2), 42);
    assert.equal(Math.round(milliseconds(first(map, 2))), 1700000123456);
  });

  it('rejects truncated or invalid protobuf payloads', () => {
    assert.throws(() => fields(Buffer.from([0x00])), /Invalid protobuf field/);
    assert.throws(() => fields(Buffer.from([0x0a, 0x10, 0x41, 0x42])), /Truncated protobuf/);
  });
});

describe('database reader & generation decoding', () => {
  it('decodes generation protobuf with usage, context breakdown, and retries', () => {
    const child = Buffer.concat([fieldBytes(1, 'skills'), fieldVarint(3, 1200)]);
    const group = Buffer.concat([fieldBytes(1, 'System Prompt'), fieldVarint(4, 5000), fieldBytes(5, child)]);
    const breakdown = fieldBytes(1, group);
    const context = Buffer.concat([fieldVarint(1, 15000), fieldBytes(3, breakdown), fieldVarint(4, 200000)]);
    const start = fieldBytes(10, context);
    const usage = Buffer.concat([fieldVarint(2, 3000), fieldVarint(3, 800), fieldVarint(5, 12000), fieldVarint(9, 200)]);
    const reqMeta = Buffer.concat([fieldBytes(1, 'request_id'), fieldBytes(2, 'req-123')]);
    const chat = Buffer.concat([
      fieldVarint(3, 1016),
      fieldBytes(4, usage),
      fieldBytes(9, start),
      fieldBytes(11, encodeTimestamp(650)),
      fieldBytes(12, encodeTimestamp(4000)),
      fieldVarint(14, 1),
      fieldBytes(19, 'gemini-3.1-pro-high'),
      fieldBytes(20, reqMeta),
      fieldBytes(21, 'Gemini 3.1 Pro (High)')
    ]);
    const genBytes = Buffer.concat([
      fieldBytes(1, chat),
      fieldVarint(2, 1),
      fieldVarint(2, 2),
      fieldBytes(4, 'exec-1')
    ]);

    const decoded = decodeGeneration(genBytes);
    assert.equal(decoded.modelName, 'Gemini 3.1 Pro (High)');
    assert.equal(decoded.responseModel, 'gemini-3.1-pro-high');
    assert.equal(decoded.requestId, 'req-123');
    assert.equal(decoded.providerInputTokens, 15000);
    assert.equal(decoded.inputTokens, 3000);
    assert.equal(decoded.cacheReadTokens, 12000);
    assert.equal(decoded.outputTokens, 800);
    assert.equal(decoded.thinkingTokens, 200);
    assert.equal(decoded.retries, 1);
    assert.deepEqual(decoded.stepIndices, [1, 2]);
    assert.equal(decoded.context.maxTokens, 200000);
    assert.equal(decoded.context.categories[0].label, 'System Prompt');
    assert.equal(decoded.context.categories[0].children[0].label, 'skills');
  });

  it('classifies compaction checkpoints accurately', () => {
    const compactionPayload = fieldBytes(30, fieldBytes(5, 'Summary of previous conversation turns...'));
    const res = classifyCheckpoint(compactionPayload, { status: 3, hasStatus: true, hasPayload: true });
    assert.equal(res.isCompaction, true);
    assert.ok(res.summaryTokens >= 500);

    const nonCompaction = fieldBytes(30, fieldBytes(4, 'Title only'));
    assert.equal(classifyCheckpoint(nonCompaction, { status: 3, hasStatus: true, hasPayload: true }).isCompaction, false);
  });

  it('reads a real SQLite conversation database safely in read-only mode', { skip: !hasSqlite }, () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-db-test-'));
    try {
      mkdirSync(join(dir, 'conversations'), { recursive: true });
      const dbPath = join(dir, 'conversations', 'conv-sqlite-1.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      `);
      const usage = Buffer.concat([fieldVarint(2, 1000), fieldVarint(3, 500), fieldVarint(5, 4000)]);
      const context = Buffer.concat([fieldVarint(1, 5000), fieldVarint(4, 100000)]);
      const chat = Buffer.concat([
        fieldBytes(4, usage),
        fieldBytes(9, fieldBytes(10, context)),
        fieldBytes(11, encodeTimestamp(400)),
        fieldBytes(12, encodeTimestamp(5000)),
        fieldBytes(21, 'Gemini 3.1 Pro (High)')
      ]);
      const genBlob = Buffer.concat([fieldBytes(1, chat), fieldVarint(2, 1)]);
      const stepMeta = Buffer.concat([
        fieldBytes(1, encodeTimestamp(1700000000000)),
        fieldBytes(6, encodeTimestamp(1700000000400)),
        fieldBytes(7, encodeTimestamp(1700000005400)),
        fieldBytes(8, encodeTimestamp(1700000005400))
      ]);
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, genBlob);
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(1, 15, 3, stepMeta, null);
      db.close();

      const parsed = readDatabase(dir, 'conv-sqlite-1', { force: true });
      assert.ok(parsed);
      assert.equal(parsed.generations.length, 1);
      assert.equal(parsed.generations[0].modelName, 'Gemini 3.1 Pro (High)');
      assert.equal(parsed.times.get(1).createdMs, 1700000000000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
