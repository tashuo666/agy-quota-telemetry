import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactStateForRenderer,
  isValidConversationId,
  parseSessionData,
  parseTurnToolDetails
} from '../lib/session-parser.mjs';

describe('session parser & lazy tool details', () => {
  it('validates conversation IDs strictly against traversal', () => {
    assert.equal(isValidConversationId('0513111d-8858-4f2e-9709-8defb67288df'), true);
    assert.equal(isValidConversationId('../etc/passwd'), false);
    assert.equal(isValidConversationId(''), false);
  });

  it('parses turns, handles step rollback, computes telemetry, and compacts payload', () => {
    const t0 = 1_700_000_000_000;
    const steps = [
      { step_index: 0, type: 'USER_INPUT', content: 'Hello', created_at: new Date(t0).toISOString() },
      // Old rolled-back step 1 that should be replaced by the second step_index 1
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'stale branch', input_tokens: 99999, output_tokens: 999 },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'Gemini 3.1 Pro (High)',
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 400,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run tests' } },
          { name: 'read_file', args: { Path: '/repo/README.md' } }
        ],
        created_at: new Date(t0 + 100).toISOString()
      },
      {
        step_index: 2,
        type: 'GENERIC',
        content: `Created At: ${new Date(t0 + 500).toISOString()}\nCompleted At: ${new Date(t0 + 2500).toISOString()}\nAll tests passed`
      },
      {
        step_index: 3,
        type: 'GENERIC',
        content: `Created At: ${new Date(t0 + 2600).toISOString()}\nCompleted At: ${new Date(t0 + 2800).toISOString()}\n# README`
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        model: 'Gemini 3.1 Pro (High)',
        content: 'Done!',
        input_tokens: 500,
        cache_read_tokens: 10000,
        output_tokens: 300,
        created_at: new Date(t0 + 3000).toISOString()
      }
    ];
    const mockDb = {
      generations: [
        {
          index: 0,
          executionId: 'e1',
          stepIndices: [1],
          modelName: 'Gemini 3.1 Pro (High)',
          providerInputTokens: 10000,
          inputTokens: 2000,
          cacheReadTokens: 8000,
          outputTokens: 400,
          thinkingTokens: 100,
          ttftMs: 400,
          streamingMs: 4000,
          retries: 0,
          retryErrors: [],
          context: { usedTokens: 10000, maxTokens: 200000, categories: [{ key: 'm', label: 'Chat Messages', tokens: 10000, children: [] }] }
        },
        {
          index: 1,
          executionId: 'e2',
          stepIndices: [4],
          modelName: 'Gemini 3.1 Pro (High)',
          providerInputTokens: 10500,
          inputTokens: 500,
          cacheReadTokens: 10000,
          outputTokens: 300,
          thinkingTokens: 50,
          ttftMs: 300,
          streamingMs: 3000,
          retries: 1,
          retryErrors: ['Stream stalled waiting for token'],
          context: { usedTokens: 10500, maxTokens: 200000, categories: [{ key: 'm', label: 'Chat Messages', tokens: 10500, children: [] }] }
        }
      ],
      times: new Map([
        [0, { createdMs: t0, completedMs: t0 }],
        [1, { createdMs: t0 + 100, viewableMs: t0 + 500, finishedMs: t0 + 4500, completedMs: t0 + 4500 }],
        [4, { createdMs: t0 + 3000, viewableMs: t0 + 3300, finishedMs: t0 + 6300, completedMs: t0 + 6300 }]
      ]),
      checkpointSteps: [],
      latestCheckpoint: null,
      checkpointRequests: [],
      plannerToolCallIds: new Map()
    };

    const parsed = parseSessionData('conv-test-1', { transcriptSteps: steps, database: mockDb, includeToolDetails: false });
    assert.equal(parsed.turns.length, 1);
    assert.equal(parsed.turns[0].status, 'complete');
    assert.equal(parsed.turns[0].toolCallCount, 2);
    assert.equal(parsed.turns[0].durationMs, 6300);
    assert.equal(parsed.telemetry.tps, 100);
    assert.equal(parsed.telemetry.avgTtftMs, 350);
    assert.equal(parsed.telemetry.toolTimeMs, 2200);
    assert.equal(parsed.contextWindow.usedPercent, 5.3);

    const compact = compactStateForRenderer(parsed);
    assert.equal(compact.turns[0].toolCallCount, 2);
    assert.equal('toolCalls' in compact.turns[0], false);
    assert.equal(compact.requestSummary.totalRetries, 1);
    assert.equal(compact.requestSummary.streamStallCount, 1);

    const details = parseTurnToolDetails('conv-test-1', 0, { transcriptSteps: steps });
    assert.equal(details.ok, true);
    assert.equal(details.toolCount, 2);
    assert.equal(details.toolGroups.length, 2);
    assert.equal(details.toolGroups[0].groupKey, 'commands');
    assert.match(details.toolGroups[0].items[0].outputPreview, /All tests passed/);
    assert.equal(details.toolGroups[1].groupKey, 'reads');
    assert.equal(details.toolGroups[1].items[0].itemLabel, 'README.md');
  });

  it('throws on invalid tool details parameters', () => {
    assert.throws(() => parseTurnToolDetails('../bad', 0), /无效的会话 ID/);
    assert.throws(() => parseTurnToolDetails('valid-id', -1), /无效的轮次起始索引/);
  });

  it('extracts deduplicated subagentRefs from invoke_subagent steps', () => {
    const t0 = 1_700_000_000_000;
    const steps = [
      { step_index: 0, type: 'USER_INPUT', content: 'Investigate', created_at: new Date(t0).toISOString() },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"Code Investigator"', TypeName: 'DeepInvestigator' } }
        ],
        created_at: new Date(t0 + 100).toISOString()
      },
      {
        step_index: 2,
        type: 'GENERIC',
        content: 'Created the following subagent:\n{\n  "conversationId": "sub-conv-123"\n}'
      }
    ];
    const parsed = parseSessionData('parent-conv', { transcriptSteps: steps, database: null });
    assert.equal(parsed.subagentRefs.length, 1);
    assert.equal(parsed.subagentRefs[0].id, 'sub-conv-123');
    assert.equal(parsed.subagentRefs[0].role, 'Code Investigator');
    assert.equal(parsed.subagentRefs[0].typeName, 'DeepInvestigator');
    assert.equal(parsed.subagentRefs[0].title, 'Code Investigator');
  });
});
