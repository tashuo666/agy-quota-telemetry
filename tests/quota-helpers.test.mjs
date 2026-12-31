import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCompactCountdown,
  quotaGroupMeta,
  resolveComposerQuota,
  resolveComposerQuotaItems,
  resolveModelQuotaGroup,
  weeklyPaceSummary
} from '../lib/quota-helpers.mjs';

const SAMPLE_GROUPS = [
  {
    displayName: 'Gemini Models',
    buckets: [
      { bucketId: 'gemini_5h', remainingFraction: 0.72, resetTimeMs: 2_000_000_000_000 },
      { bucketId: 'gemini_weekly', remainingFraction: 0.45, resetTimeMs: 2_000_300_000_000 }
    ]
  },
  {
    displayName: 'Claude & GPT',
    buckets: [
      { bucketId: '3p_5h', remainingFraction: 0.90, resetTimeMs: 2_000_000_000_000 },
      { bucketId: '3p_weekly', remainingFraction: 0.20, resetTimeMs: 2_000_300_000_000 }
    ]
  }
];

describe('quota helpers', () => {
  it('identifies quota group metadata and matches model labels', () => {
    assert.equal(quotaGroupMeta(SAMPLE_GROUPS[0]).key, 'gemini');
    assert.equal(quotaGroupMeta(SAMPLE_GROUPS[1]).compactName, 'Claude/GPT');
    assert.equal(resolveModelQuotaGroup('Claude Opus 4.6 (Thinking)', SAMPLE_GROUPS), 'claude');
    assert.equal(resolveModelQuotaGroup('Gemini 3.1 Pro (High)', SAMPLE_GROUPS), 'gemini');
    assert.equal(resolveModelQuotaGroup('Orchestrator (Neon)', SAMPLE_GROUPS), 'gemini');
  });

  it('resolves composer quota windows (both, auto, 5h, weekly)', () => {
    const both = resolveComposerQuotaItems(SAMPLE_GROUPS, 'Gemini 3.1 Pro (High)', 'both');
    assert.equal(both.length, 2);
    assert.equal(both[0].window, '5h');
    assert.equal(both[1].window, 'weekly');

    // Auto picks the tighter remaining fraction (weekly 0.20 < 5h 0.90 for Claude)
    const autoClaude = resolveComposerQuota(SAMPLE_GROUPS, 'Claude Sonnet 4.6', 'auto');
    assert.equal(autoClaude.window, 'weekly');
    assert.equal(autoClaude.fraction, 0.20);

    const fiveH = resolveComposerQuota(SAMPLE_GROUPS, 'Claude Sonnet 4.6', '5h');
    assert.equal(fiveH.window, '5h');
    assert.equal(fiveH.fraction, 0.90);
  });

  it('computes weekly pace status, daily budget, and projection', () => {
    const DAY = 86_400_000;
    const now = 1_700_000_000_000;
    // Day 4 of 7 (3.5 days remaining -> expected 50% remaining). Actual remaining 30% -> fast (-20% delta).
    const fast = weeklyPaceSummary({
      bucketId: 'gemini_weekly',
      remainingFraction: 0.30,
      resetTimeMs: now + 3.5 * DAY
    }, now);
    assert.equal(fast.status, 'fast');
    assert.equal(fast.dayIndex, 4);
    assert.equal(fast.willLastUntilReset, false);

    // Same point in cycle, actual remaining 70% -> surplus (+20% delta).
    const surplus = weeklyPaceSummary({
      bucketId: 'gemini_weekly',
      remainingFraction: 0.70,
      resetTimeMs: now + 3.5 * DAY
    }, now);
    assert.equal(surplus.status, 'surplus');
    assert.equal(surplus.willLastUntilReset, true);
  });

  it('formats compact countdowns in zh-CN and English', () => {
    const now = 1_700_000_000_000;
    assert.equal(formatCompactCountdown(now + 2 * 3_600_000 + 15 * 60_000, now, 'zh-CN'), '2小时15分后');
    assert.equal(formatCompactCountdown(now + 2 * 3_600_000 + 15 * 60_000, now, 'en'), '2h 15m');
    assert.equal(formatCompactCountdown(now - 1000, now, 'zh-CN'), '');
  });
});
