import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PRICING_RATES,
  estimateCacheSavingsUsd,
  estimateRequestCostUsd,
  estimateRequestsCostUsd,
  formatCurrency,
  modelKey,
  pricingKey,
  resolveActiveRate
} from '../lib/pricing.mjs';
import { compactStateForRenderer, parseSessionData } from '../lib/session-parser.mjs';

describe('pricing & currency helpers', () => {
  it('resolves official rates across Gemini, Claude, legacy gemini-4 aliases, and Orchestrator roles', () => {
    assert.equal(modelKey('Gemini Neon (High)'), 'gemini-neon');
    assert.equal(modelKey('Claude Sonnet 5.5'), 'claude-sonnet-5-5');
    assert.equal(pricingKey({ model: 'Orchestrator (Neon)', role: 'planner' }), 'gemini-neon');
    assert.equal(pricingKey({ model: 'Orchestrator', role: 'execution' }), 'gemini-hydrogen');
    assert.equal(pricingKey({ model: 'Orchestrator (Carbon)', role: 'planner' }), 'gemini-carbon');
    assert.equal(pricingKey({ model: 'Orchestrator (Claude Opus 5.5)', role: 'planner' }), 'claude-opus-5-5');
    assert.equal(pricingKey({ model: 'Orchestrator (Gemini 2.5 Flash)', role: 'planner' }), 'gemini-2.5-flash');

    assert.deepEqual(resolveActiveRate({ model: 'Gemini Neon (High)' })?.input, 3);
    assert.deepEqual(resolveActiveRate({ model: 'gemini-4-neon' })?.output, 15);
    assert.deepEqual(resolveActiveRate({ model: 'Gemini Helium (Medium)' })?.input, 1.5);
    assert.deepEqual(resolveActiveRate({ model: 'Gemini Hydrogen (Low)' })?.input, 1.5);
    assert.deepEqual(resolveActiveRate({ model: 'Gemini Carbon (High)' })?.input, 4);
    assert.deepEqual(resolveActiveRate({ model: 'Gemini Argon' })?.output, 20);
    assert.deepEqual(resolveActiveRate({ model: 'Claude Opus 5.5' })?.input, 4);
    assert.deepEqual(resolveActiveRate({ model: 'Claude Sonnet 4.6' })?.output, 15);
    assert.equal(resolveActiveRate({ model: 'Unknown Custom Model' }), null);
    assert.ok(DEFAULT_PRICING_RATES.length >= 15);
  });

  it('computes request cost, batch sum, and cache savings accurately', () => {
    // Gemini Neon: input 3, cache 0.15, output 15 ($/1M)
    const neonReq = { model: 'Gemini Neon (High)', inputTokens: 1_000_000, cacheReadTokens: 2_000_000, outputTokens: 100_000 };
    assert.ok(Math.abs(estimateRequestCostUsd(neonReq) - (3 + 0.3 + 1.5)) < 1e-9);
    assert.ok(Math.abs(estimateCacheSavingsUsd([neonReq]) - (2 * (3 - 0.15))) < 1e-9);

    const unknownReq = { model: 'totally-unknown-llm', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500 };
    assert.equal(estimateRequestCostUsd(unknownReq), null);
    assert.equal(estimateRequestsCostUsd([unknownReq]), null);
    assert.ok(Math.abs(estimateRequestsCostUsd([neonReq, unknownReq]) - 4.8) < 1e-9);
  });

  it('formats currencies including sub-cent values, JPY decimals, and invalid inputs', () => {
    assert.equal(formatCurrency(0.24, 'USD'), '$0.24');
    assert.equal(formatCurrency(0.0042, 'USD'), '$0.0042');
    assert.equal(formatCurrency(1, 'CNY'), '¥6.70');
    assert.equal(formatCurrency(0.24, 'JPY'), '¥36');
    assert.equal(formatCurrency(0.00001, 'JPY'), '< ¥0.01');
    assert.equal(formatCurrency(0, 'JPY'), '¥0');
    assert.equal(formatCurrency(null, 'USD'), '-');
    assert.equal(formatCurrency(Number.NaN, 'CNY'), '-');
    assert.equal(formatCurrency(0.5, 'UNKNOWN'), '$0.50');
  });

  it('computes per-turn cost, cumulative session cost, and modelBreakdown cost in parseSessionData', () => {
    const transcriptSteps = [
      { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: '2026-12-31T01:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Reply 1', created_at: '2026-12-31T01:00:01Z' },
      { step_index: 2, type: 'USER_INPUT', content: 'Turn 2', created_at: '2026-12-31T01:01:00Z' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2', created_at: '2026-12-31T01:01:01Z' }
    ];
    const database = {
      times: new Map([
        [0, { createdMs: Date.parse('2026-12-31T01:00:00Z'), completedMs: Date.parse('2026-12-31T01:00:00Z') }],
        [1, { createdMs: Date.parse('2026-12-31T01:00:01Z'), finishedMs: Date.parse('2026-12-31T01:00:05Z'), completedMs: Date.parse('2026-12-31T01:00:05Z') }],
        [2, { createdMs: Date.parse('2026-12-31T01:01:00Z'), completedMs: Date.parse('2026-12-31T01:01:00Z') }],
        [3, { createdMs: Date.parse('2026-12-31T01:01:01Z'), finishedMs: Date.parse('2026-12-31T01:01:05Z'), completedMs: Date.parse('2026-12-31T01:01:05Z') }]
      ]),
      generations: [
        {
          executionId: 'e1', index: 0, requestId: 'r1', stepIndices: [1],
          modelName: 'Gemini Neon (High)', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000,
          thinkingTokens: 2_000, ttftMs: 400, streamingMs: 1000
        },
        {
          executionId: 'e2', index: 1, requestId: 'r2', stepIndices: [3],
          modelName: 'Gemini Helium (Medium)', inputTokens: 50_000, cacheReadTokens: 200_000, outputTokens: 20_000,
          thinkingTokens: 0, ttftMs: 300, streamingMs: 1000
        }
      ],
      checkpointSteps: [],
      checkpointRequests: [],
      latestCheckpoint: null,
      plannerToolCallIds: new Map()
    };

    const parsed = parseSessionData('cost-test-conv', { transcriptSteps, database });
    // Turn 1 (Neon): 0.1*3 + 0.01*15 = 0.45
    // Turn 2 (Helium): 0.05*1.5 + 0.2*0.075 + 0.02*7.5 = 0.075 + 0.015 + 0.15 = 0.24
    assert.ok(Math.abs(parsed.turns[0].costUsd - 0.45) < 1e-9);
    assert.ok(Math.abs(parsed.turns[0].cumulativeCostUsd - 0.45) < 1e-9);
    assert.ok(Math.abs(parsed.turns[1].costUsd - 0.24) < 1e-9);
    assert.ok(Math.abs(parsed.turns[1].cumulativeCostUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(parsed.costUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(parsed.telemetry.costUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(parsed.cacheSavingsUsd - (0.2 * (1.5 - 0.075))) < 1e-9);
    assert.equal(parsed.modelBreakdown.length, 2);
    assert.ok(parsed.modelBreakdown.every(m => m.costUsd > 0));

    const compact = compactStateForRenderer(parsed);
    assert.ok(Math.abs(compact.costUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(compact.turns[1].cumulativeCostUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(compact.telemetry.costUsd - 0.69) < 1e-9);
    assert.ok(Math.abs(compact.modelBreakdown[0].costUsd) > 0);
  });
});
