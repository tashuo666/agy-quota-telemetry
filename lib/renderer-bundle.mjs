import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from './settings.mjs';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = JSON.parse(readFileSync(join(LIB_DIR, '..', 'package.json'), 'utf8')).version;

let cachedAssets = null;

function stripExports(source) {
  return source
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b)/gm, '');
}

export function loadRendererAssets() {
  if (cachedAssets) return cachedAssets;
  const quotaHelpers = stripExports(readFileSync(join(LIB_DIR, 'quota-helpers.mjs'), 'utf8'));
  const clientScript = readFileSync(join(LIB_DIR, 'renderer-client.js'), 'utf8');
  const bundleHash = createHash('sha256')
    .update(`${PLUGIN_VERSION}\n${quotaHelpers}\n${clientScript}`)
    .digest('hex')
    .slice(0, 16);
  const rawBytes = Buffer.byteLength(quotaHelpers, 'utf8') + Buffer.byteLength(clientScript, 'utf8');
  cachedAssets = { version: PLUGIN_VERSION, quotaHelpers, clientScript, bundleHash, rawBytes };
  return cachedAssets;
}

export function buildRendererSource({ origin, settings = DEFAULT_SETTINGS, assets = loadRendererAssets() } = {}) {
  const { version, quotaHelpers, clientScript, bundleHash } = assets;
  const originGuard = origin ? `location.origin === ${JSON.stringify(origin)} && ` : '';
  return `(() => {
  if (${originGuard}window === window.top) {
    const cur = globalThis.__agyQuotaTelemetry;
    if (cur && cur.version === ${JSON.stringify(version)} && cur.bundleHash === ${JSON.stringify(bundleHash)} && cur.healthy) return;
    if (globalThis.__agyQtBootPending) return;
    globalThis.__agyQtBootPending = true;
    globalThis.__agyQtMeta = {
      version: ${JSON.stringify(version)},
      bundleHash: ${JSON.stringify(bundleHash)},
      defaultSettings: ${JSON.stringify(DEFAULT_SETTINGS)},
      initialSettings: ${JSON.stringify(settings)}
    };
    const __qtQuotaHelpers = (() => {
${quotaHelpers}
      return {
        quotaGroupMeta,
        timestampToMs,
        readBucketFraction,
        readBucketResetMs,
        readBucketWindow,
        resolveModelQuotaGroup,
        resolveComposerQuotaBuckets,
        resolveComposerQuota,
        resolveComposerQuotaItems,
        weeklyPaceSummary,
        formatCompactCountdown
      };
    })();
    globalThis.__agyQtQuotaHelpers = __qtQuotaHelpers;
${clientScript}
  }
})();`;
}
