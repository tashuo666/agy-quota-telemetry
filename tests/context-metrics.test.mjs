import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { contextSnapshot, modelContexts, shortModelName } from '../lib/context.mjs';
import {
  classifyModelRouting,
  isBufferedTailFlush,
  resolveRequestSpeed,
  summarizeRequestSpeed,
  summarizeTtftValues
} from '../lib/metrics.mjs';

describe('context window snapshot & multi-model summary', () => {
  it('apportions categories, splits skills out of System Prompt, and computes percentages', () => {
    const gen = {
      stepIndices: [0, 1],
      providerInputTokens: 50000,
      context: {
        usedTokens: 48000,
        maxTokens: 200000,
        categories: [
          {
            key: 'sys',
            label: 'System Prompt',
            tokens: 10000,
            children: [
              { label: 'base', tokens: 7000 },
              { label: 'skills', tokens: 3000 }
            ]
          },
          { key: 'msg', label: 'Chat Messages', tokens: 38000, children: [] }
        ]
      }
    };
    const snap = contextSnapshot(gen);
    assert.equal(snap.usedTokens, 50000);
    assert.equal(snap.maxTokens, 200000);
    assert.equal(snap.usedPercent, 25);
    assert.equal(snap.source, 'provider-usage');
    assert.ok(snap.categories.some(c => c.label === 'Skills'));
    assert.ok(snap.categories.some(c => c.key === 'free' && c.tokens === 150000));
    const nonFreeSum = snap.categories.filter(c => c.key !== 'free').reduce((s, c) => s + c.tokens, 0);
    assert.equal(nonFreeSum, 50000);
  });

  it('handles post-compaction estimation cleanly', () => {
    const gen = {
      stepIndices: [1, 2],
      providerInputTokens: 160000,
      context: {
        usedTokens: 160000,
        maxTokens: 200000,
        categories: [
          { key: 'sys', label: 'System Prompt', tokens: 10000 },
          { key: 'msg', label: 'Chat Messages', tokens: 150000 }
        ]
      }
    };
    const snap = contextSnapshot(gen, 0, { stepIndex: 5, summaryTokens: 8000 });
    assert.equal(snap.compactedPending, true);
    assert.equal(snap.preCompactUsedTokens, 160000);
    assert.equal(snap.usedTokens, 18000);
    assert.equal(snap.usedPercent, 9);
  });

  it('tracks multi-model Orchestrator roles and short model names', () => {
    assert.equal(shortModelName('Gemini 3.1 Pro (High)'), '3.1 Pro');
    assert.equal(shortModelName('Gemini 4 Neon (High)'), 'Neon');

    const gens = [
      { modelName: 'Orchestrator (Neon)', modelEnum: 1537, executionModelEnum: 1669, role: 'planner', stepIndices: [1], providerInputTokens: 20000, context: { maxTokens: 200000 } },
      { modelName: 'Gemini Hydrogen (Orchestrator)', modelEnum: 1669, executionModelEnum: 1669, role: 'execution', stepIndices: [2], providerInputTokens: 12000, context: { maxTokens: 1000000 } }
    ];
    const mc = modelContexts(gens);
    assert.equal(mc.hasOrchestrator, true);
    assert.equal(mc.models.length, 2);
    assert.equal(mc.models[1].isCurrent, true);
  });
});

describe('telemetry metrics: speed, TTFT, and model routing', () => {
  it('detects buffered tail flush and falls back to whole-request duration', () => {
    assert.equal(isBufferedTailFlush(800, 120, 10000), true);
    const speed = resolveRequestSpeed({ outputTokens: 800, ttftMs: 9880, streamingMs: 120, durationMs: 10000 });
    assert.equal(speed.tpsMode, 'whole');
    assert.equal(speed.tps, 80);

    const normal = resolveRequestSpeed({ outputTokens: 400, ttftMs: 1000, streamingMs: 4000, durationMs: 5000 });
    assert.equal(normal.tpsMode, 'stream');
    assert.equal(normal.tps, 100);
  });

  it('computes robust average and peak TPS with IQR outlier fence', () => {
    const rows = [
      { outputTokens: 300, streamingMs: 4000, durationMs: 5000, tpsMode: 'stream', tpsDurationMs: 4000 },
      { outputTokens: 320, streamingMs: 4000, durationMs: 5000, tpsMode: 'stream', tpsDurationMs: 4000 },
      { outputTokens: 280, streamingMs: 4000, durationMs: 5000, tpsMode: 'stream', tpsDurationMs: 4000 },
      { outputTokens: 310, streamingMs: 4000, durationMs: 5000, tpsMode: 'stream', tpsDurationMs: 4000 },
      { outputTokens: 290, streamingMs: 4000, durationMs: 5000, tpsMode: 'stream', tpsDurationMs: 4000 },
      // Extreme outlier burst where wholeTps is much lower than streaming tps
      { outputTokens: 2000, streamingMs: 3100, durationMs: 30000, tpsMode: 'stream', tpsDurationMs: 3100 }
    ];
    const summary = summarizeRequestSpeed(rows);
    assert.ok(summary.peakTps < 100, `Expected outlier to be fenced, got peakTps=${summary.peakTps}`);
  });

  it('summarizes TTFT percentiles and classifies model routing variants', () => {
    const ttft = summarizeTtftValues([200, 400, 600, 800, 1000]);
    assert.equal(ttft.avgTtftMs, 600);
    assert.equal(ttft.p50TtftMs, 600);
    assert.equal(ttft.p90TtftMs, 920);

    assert.equal(classifyModelRouting({ model: 'Gemini 3.1 Pro (High)', responseModel: 'gemini-3.1-pro-high' }).kind, 'matched');
    assert.equal(classifyModelRouting({ model: 'Gemini Neon (High)', responseModel: 'gemini-4-neon-high' }).kind, 'matched');
    const variant = classifyModelRouting({ model: 'Gemini 3.1 Pro (High)', responseModel: 'gemini-3.1-pro-trial-a' });
    assert.equal(variant.kind, 'variant');
    assert.equal(variant.badge, 'trial');
    assert.equal(classifyModelRouting({ model: 'Claude Opus 4.6 (Thinking)', responseModel: 'gemini-3.1-pro' }).kind, 'mismatch');
  });
});
