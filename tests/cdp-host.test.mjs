import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isHubTarget, readDevToolsActivePort, startCdpHost } from '../lib/cdp-host.mjs';
import { createSettingsStore } from '../lib/settings.mjs';

function createMockCdpClient() {
  const handlers = new Set();
  const closeListeners = new Set();
  const sent = [];
  const client = {
    sent,
    socket: {
      readyState: 1,
      addEventListener(type, fn) {
        if (type === 'close') closeListeners.add(fn);
      }
    },
    onEvent(fn) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    emit(msg) {
      for (const fn of handlers) fn(msg);
    },
    async send(method, params = {}) {
      sent.push({ method, params });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      return {};
    },
    close() {
      this.socket.readyState = 3;
      for (const fn of closeListeners) fn();
    }
  };
  return client;
}

describe('event-driven CDP host', () => {
  it('identifies Antigravity hub targets and reads DevToolsActivePort', () => {
    assert.equal(isHubTarget({ type: 'page', title: 'Chat - Antigravity', url: 'http://127.0.0.1:50011/c/abc-123' }), true);
    assert.equal(isHubTarget({ type: 'page', title: 'Loading', url: 'data:text/html,hi' }), false);
    assert.equal(isHubTarget({ type: 'page', title: 'External', url: 'https://example.com/' }), false);

    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-port-'));
    try {
      const portFile = join(dir, 'DevToolsActivePort');
      writeFileSync(portFile, '50008\n/devtools/browser/test-id\n');
      const parsed = readDevToolsActivePort(portFile);
      assert.deepEqual(parsed, {
        port: 50008,
        browserWsUrl: 'ws://127.0.0.1:50008/devtools/browser/test-id'
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('connects via Target.setDiscoverTargets, attaches instantly on targetCreated, and handles RPC & settings broadcast', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-cdp-'));
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '50008\n/devtools/browser/mock-browser\n');

    const browserMock = createMockCdpClient();
    const pageMock = createMockCdpClient();

    const origSend = browserMock.send.bind(browserMock);
    browserMock.send = async (method, params) => {
      const res = await origSend(method, params);
      if (method === 'Target.setDiscoverTargets') {
        queueMicrotask(() => {
          browserMock.emit({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: 'page-1',
                type: 'page',
                title: 'Test - Antigravity',
                url: 'http://127.0.0.1:50011/c/conv-abc'
              }
            }
          });
        });
      }
      return res;
    };

    const settings = createSettingsStore(dir);
    const stop = startCdpHost({
      settings,
      portFile,
      appDataDir: dir,
      connect: async url => {
        if (url.includes('/devtools/browser/')) return browserMock;
        if (url.includes('/devtools/page/page-1')) return pageMock;
        throw new Error(`Unexpected WS URL: ${url}`);
      },
      parseSession: cid => ({
        conversationId: cid,
        contextWindow: { usedTokens: 1200, maxTokens: 200000, usedPercent: 0.6, categories: [] },
        telemetry: { tps: 88.5, requestCount: 1 },
        turns: [{ turnNumber: 1, stepIndexStart: 0, stepIndexEnd: 2, toolCallCount: 1 }],
        requests: []
      }),
      parseTools: (cid, step) => ({
        ok: true,
        conversationId: cid,
        stepIndexStart: step,
        toolCount: 1,
        toolGroups: [{ groupKey: 'reads', groupLabel: '文件读取', items: [{ id: '1', itemLabel: 'a.js' }] }]
      })
    });

    try {
      // Wait briefly for microtask + attach
      await new Promise(r => setTimeout(r, 60));

      const health = stop.health();
      assert.equal(health.mode, 'event-driven');
      assert.equal(health.connected, true);
      assert.equal(health.attachedTargets, 1);
      assert.ok(health.lastAttachMs != null && health.lastAttachMs < 150, `Expected fast attach <150ms, got ${health.lastAttachMs}ms`);
      assert.ok(health.bundleBytes < 128 * 1024, `Expected lightweight bundle <128KB, got ${health.bundleBytes}B`);

      // Verify Page.addScriptToEvaluateOnNewDocument + Runtime.addBinding were called
      assert.ok(pageMock.sent.some(m => m.method === 'Runtime.addBinding' && m.params.name === '__agyQtHost'));
      assert.ok(pageMock.sent.some(m => m.method === 'Page.addScriptToEvaluateOnNewDocument'));

      // Verify RPC dispatch via Runtime.bindingCalled
      pageMock.emit({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyQtHost',
          executionContextId: 7,
          payload: JSON.stringify({ id: 42, method: 'session.state', params: { conversationId: 'conv-abc' } })
        }
      });
      await new Promise(r => setTimeout(r, 20));
      const replyEval = pageMock.sent.find(m => m.method === 'Runtime.evaluate' && String(m.params.expression).includes('__agyQtReceive?.(42,'));
      assert.ok(replyEval, 'Expected host reply to be evaluated in renderer');
      assert.match(replyEval.params.expression, /"tps":88\.5/);

      // Verify lazy tool details RPC
      const toolReply = await stop.handleRpc('turn.toolDetails', { conversationId: 'conv-abc', stepIndexStart: 0 });
      assert.equal(toolReply.ok, true);
      assert.equal(toolReply.toolCount, 1);

      // Verify quota.sync RPC stores live quota snapshot
      const syncReply = await stop.handleRpc('quota.sync', {
        fetchedAtMs: 1234567890,
        groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, resetTimeMs: 1234567890 + 86400000 }] }]
      });
      assert.equal(syncReply.ok, true);
      assert.equal(stop.getQuotaState().fetchedAtMs, 1234567890);
      assert.equal(stop.getQuotaState().groups.length, 1);

      // Verify subagents.stats RPC returns compact context/telemetry and filters invalid IDs
      const subReply = await stop.handleRpc('subagents.stats', {
        conversationIds: ['sub-1', '../bad', 'sub-1']
      });
      assert.equal(subReply.ok, true);
      assert.ok(subReply.items['sub-1']);
      assert.equal(subReply.items['sub-1'].contextWindow.usedPercent, 0.6);
      assert.equal(subReply.items['sub-1'].telemetry.tps, 88.5);
      assert.equal('../bad' in subReply.items, false);

      // Verify live settings broadcast
      settings.set({ composerQuotaHalo: false });
      await new Promise(r => setTimeout(r, 20));
      assert.ok(pageMock.sent.some(m => m.method === 'Runtime.evaluate' && String(m.params.expression).includes('"composerQuotaHalo":false')));

      // Verify Target.targetDestroyed detaches cleanly
      browserMock.emit({ method: 'Target.targetDestroyed', params: { targetId: 'page-1' } });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(stop.health().attachedTargets, 0);
    } finally {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to HTTP /json/list when browser WS fails and serializes rapid settings updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-qt-fallback-'));
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '50008\n/devtools/browser/broken\n');

    let scriptSeq = 0;
    const removedIds = [];
    const addedIds = [];
    const pageMock = createMockCdpClient();
    const origPageSend = pageMock.send.bind(pageMock);
    pageMock.send = async (method, params = {}) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        await new Promise(r => setTimeout(r, 15));
        const id = `script-${++scriptSeq}`;
        addedIds.push(id);
        return { identifier: id };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        removedIds.push(params.identifier);
        return {};
      }
      return origPageSend(method, params);
    };

    const settings = createSettingsStore(dir);
    const stop = startCdpHost({
      settings,
      portFile,
      appDataDir: dir,
      connect: async url => {
        if (url.includes('/devtools/browser/')) throw new Error('Browser WS refused');
        if (url.includes('/devtools/page/page-fb')) return pageMock;
        throw new Error(`Unexpected WS URL: ${url}`);
      },
      fetchTargets: async () => ([
        {
          id: 'page-fb',
          type: 'page',
          title: 'Fallback - Antigravity',
          url: 'http://127.0.0.1:50011/c/conv-fb',
          webSocketDebuggerUrl: 'ws://127.0.0.1:50008/devtools/page/page-fb'
        }
      ])
    });

    try {
      await new Promise(r => setTimeout(r, 100));
      const health = stop.health();
      assert.equal(health.mode, 'poll-fallback');
      assert.equal(health.attachedTargets, 1);

      // Fire two rapid consecutive settings updates and ensure script replacement is serialized
      settings.set({ composerQuotaHalo: false });
      settings.set({ language: 'en' });
      await new Promise(r => setTimeout(r, 120));

      assert.deepEqual(addedIds, ['script-1', 'script-2', 'script-3']);
      assert.deepEqual(removedIds, ['script-1', 'script-2']);
    } finally {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
