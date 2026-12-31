import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsageAggregator, resolveQuotaCycleWindow } from '../lib/usage-aggregator.mjs';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

describe('quota cycle usage aggregator', () => {
  it('resolves weeklyQuota, 5hQuota, today, and 7d windows accurately', () => {
    const now = Date.parse('2026-12-31T08:00:00Z');
    const groups = [
      {
        displayName: 'Gemini',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.72, resetTimeMs: now + 2 * HOUR_MS },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTimeMs: now + 3 * DAY_MS }
        ]
      },
      {
        displayName: 'Claude / GPT',
        buckets: [
          { bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 1, resetTimeMs: null, description: '' }
        ]
      }
    ];

    const weekly = resolveQuotaCycleWindow('weeklyQuota', { groups, fetchedAtMs: now - HOUR_MS, now });
    assert.equal(weekly.status, 'active');
    assert.equal(weekly.startMs, now - 4 * DAY_MS);
    assert.equal(weekly.resetTimeMs, now + 3 * DAY_MS);
    assert.equal(weekly.match({ model: 'Gemini Neon (High)', timestampMs: now - 3 * DAY_MS }), true);
    assert.equal(weekly.match({ model: 'Gemini Neon (High)', timestampMs: now - 5 * DAY_MS }), false);
    // Unstarted Claude pool only includes requests after fetchedAtMs
    assert.equal(weekly.match({ model: 'Claude Sonnet 5.5', timestampMs: now - 2 * HOUR_MS }), false);
    assert.equal(weekly.match({ model: 'Claude Sonnet 5.5', timestampMs: now - 30 * 60_000 }), true);

    const fiveH = resolveQuotaCycleWindow('5hQuota', { groups, fetchedAtMs: now, now });
    assert.equal(fiveH.status, 'active');
    assert.equal(fiveH.startMs, now - 3 * HOUR_MS);
    assert.equal(fiveH.match({ model: 'Gemini Neon (High)', timestampMs: now - HOUR_MS }), true);
    assert.equal(fiveH.match({ model: 'Gemini Neon (High)', timestampMs: now - 4 * HOUR_MS }), false);

    const fallback = resolveQuotaCycleWindow('weeklyQuota', { groups: [], now });
    assert.equal(fallback.status, 'fallback');
    assert.equal(fallback.startMs, now - 7 * DAY_MS);

    const today = resolveQuotaCycleWindow('today', { now });
    assert.equal(today.status, 'calendar');
    assert.ok(today.startMs <= now);

    const sevenD = resolveQuotaCycleWindow('7d', { now });
    assert.equal(sevenD.status, 'rolling');
    assert.equal(sevenD.startMs, now - 7 * DAY_MS);
  });

  it('aggregates across conversations, respects WAL mtime, caches results, and computes cost/pools/models', () => {
    const appData = mkdtempSync(join(tmpdir(), 'agy-qt-usage-'));
    try {
      const convDir = join(appData, 'conversations');
      mkdirSync(convDir, { recursive: true });
      const now = Date.parse('2026-12-31T08:00:00Z');
      const oldSec = (now - 10 * DAY_MS) / 1000;
      const freshSec = (now - 30 * 60_000) / 1000;

      // Old conversation untouched for 10 days -> must be skipped
      writeFileSync(join(convDir, 'old-conv.db'), 'x');
      utimesSync(join(convDir, 'old-conv.db'), oldSec, oldSec);

      // WAL-only active conversation (old .db mtime, fresh .db-wal mtime) -> must be scanned
      writeFileSync(join(convDir, 'wal-conv.db'), 'x');
      utimesSync(join(convDir, 'wal-conv.db'), oldSec, oldSec);
      writeFileSync(join(convDir, 'wal-conv.db-wal'), 'waldata');
      utimesSync(join(convDir, 'wal-conv.db-wal'), freshSec, freshSec);

      let readCount = 0;
      const aggregator = createUsageAggregator({
        appDataDir: appData,
        readDb: (_dir, convId) => {
          readCount++;
          assert.equal(convId, 'wal-conv');
          return {
            times: new Map([
              [1, { createdMs: now - HOUR_MS, finishedMs: now - HOUR_MS + 2000 }],
              [2, { createdMs: now - 30 * 60_000, finishedMs: now - 30 * 60_000 + 3000 }],
              [3, { createdMs: now - 8 * DAY_MS, finishedMs: now - 8 * DAY_MS + 1000 }]
            ]),
            generations: [
              { modelName: 'Gemini Neon (High)', stepIndices: [1], inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 10_000, thinkingTokens: 1_000 },
              { modelName: 'Gemini Helium (Medium)', stepIndices: [2], inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 20_000, thinkingTokens: 0 },
              // Older than cycle window -> excluded
              { modelName: 'Gemini Neon (High)', stepIndices: [3], inputTokens: 999_000, cacheReadTokens: 0, outputTokens: 999_000, thinkingTokens: 0 }
            ],
            checkpointRequests: []
          };
        }
      });

      const quotaState = {
        fetchedAtMs: now - 1000,
        groups: [
          {
            displayName: 'Gemini',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.35, resetTimeMs: now + 2 * DAY_MS }
            ]
          }
        ]
      };

      const res1 = aggregator.summarize({ preset: 'weeklyQuota', quotaState, now });
      assert.equal(readCount, 1);
      assert.equal(res1.status, 'active');
      assert.equal(res1.conversationCount, 1);
      assert.equal(res1.requestCount, 2);
      assert.equal(res1.totalTokens, 380_000);
      assert.equal(res1.inputTokens, 150_000);
      assert.equal(res1.cacheReadTokens, 200_000);
      assert.equal(res1.outputTokens, 30_000);
      // Neon: 0.1*3 + 0.2*0.15 + 0.01*15 = 0.48; Helium: 0.05*1.5 + 0.02*7.5 = 0.225 -> total 0.705
      assert.ok(Math.abs(res1.costUsd - 0.705) < 1e-9);
      assert.ok(Math.abs(res1.cacheSavingsUsd - (0.2 * (3 - 0.15))) < 1e-9);
      assert.equal(res1.pools.length, 1);
      assert.equal(res1.pools[0].usedPercent, 65);
      assert.equal(res1.pools[0].remainingPercent, 35);
      assert.equal(res1.models.length, 2);
      assert.equal(res1.models[0].shortName, 'Neon');

      // Second call hits cache (no extra DB read)
      const res2 = aggregator.summarize({ preset: 'weeklyQuota', quotaState, now });
      assert.equal(readCount, 1);
      assert.equal(res2.totalTokens, 380_000);

      // Force refresh bypasses cache
      aggregator.summarize({ preset: 'weeklyQuota', quotaState, now, force: true });
      assert.equal(readCount, 2);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  });

  it('classifies root vs subagent conversations via trajectoryMeta with zero extra DB opens', () => {
    const appData = mkdtempSync(join(tmpdir(), 'agy-qt-usage-sub-'));
    try {
      const convDir = join(appData, 'conversations');
      mkdirSync(convDir, { recursive: true });
      const now = Date.parse('2026-12-31T08:00:00Z');
      const freshSec = (now - 10 * 60_000) / 1000;

      for (const id of ['root-1', 'sub-d1', 'sub-d2']) {
        const p = join(convDir, `${id}.db`);
        writeFileSync(p, 'x');
        utimesSync(p, freshSec, freshSec);
      }

      const dbReads = [];
      const aggregator = createUsageAggregator({
        appDataDir: appData,
        readDb: (_dir, convId) => {
          dbReads.push(convId);
          if (convId === 'root-1') {
            return {
              trajectoryMeta: { parentConversationId: '', rootConversationId: 'root-1', nestingDepth: 0 },
              times: new Map([[1, { createdMs: now - 20 * 60_000 }]]),
              generations: [{ modelName: 'Gemini Neon (High)', stepIndices: [1], inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 }],
              checkpointRequests: []
            };
          }
          if (convId === 'sub-d1') {
            return {
              trajectoryMeta: { parentConversationId: 'root-1', rootConversationId: 'root-1', nestingDepth: 1 },
              times: new Map([[1, { createdMs: now - 15 * 60_000 }]]),
              generations: [{ modelName: 'Gemini Neon (High)', stepIndices: [1], inputTokens: 200_000, cacheReadTokens: 0, outputTokens: 20_000 }],
              checkpointRequests: []
            };
          }
          return {
            trajectoryMeta: { parentConversationId: 'sub-d1', rootConversationId: 'root-1', nestingDepth: 2 },
            times: new Map([[1, { createdMs: now - 10 * 60_000 }]]),
            generations: [{ modelName: 'Claude Opus 4.6 (Thinking)', stepIndices: [1], inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 }],
            checkpointRequests: []
          };
        }
      });

      const res = aggregator.summarize({ preset: '7d', now });
      assert.equal(dbReads.length, 3); // Exactly one read per DB, zero extra opens
      assert.equal(res.conversationCount, 3);
      assert.equal(res.rootConversationCount, 1);
      assert.equal(res.subagentConversationCount, 2);
      assert.equal(res.requestCount, 3);
      assert.equal(res.rootRequestCount, 1);
      assert.equal(res.subagentRequestCount, 2);
      assert.equal(res.rootTotalTokens, 110_000);
      assert.equal(res.subagentTotalTokens, 330_000);
      // root-1: 0.1*3 + 0.01*15 = 0.45
      // sub-d1: 0.2*3 + 0.02*15 = 0.90; sub-d2: 0.1*5 + 0.01*25 = 0.75 -> sub total 1.65
      assert.ok(Math.abs(res.rootCostUsd - 0.45) < 1e-9);
      assert.ok(Math.abs(res.subagentCostUsd - 1.65) < 1e-9);
      assert.ok(Math.abs(res.costUsd - 2.10) < 1e-9);
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  });
});
