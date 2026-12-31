import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  language: 'zh-CN',
  // Quota features
  composerQuota: true,
  composerQuotaWindow: 'both',       // 'both' | '5h' | 'weekly' | 'auto'
  composerQuotaHalo: true,
  composerQuotaHaloWindow: 'auto',   // 'auto' | '5h' | 'weekly'
  composerQuotaHaloTone: 'semantic', // 'semantic' | 'monochrome'
  overviewQuota: true,
  hideClaudeQuota: false,
  // Telemetry features
  contextRing: true,
  speedStats: true,
  timing: true,
  turnMeta: true,
  showCost: true,
  currency: 'USD',
  toolDetails: false,
  // Appearance
  composerIndicatorTone: 'semantic', // 'semantic' | 'muted'
  composerIndicatorCompact: false,
  tokenUnit: 'compact'               // 'compact' | 'exact'
});

const ENUM_VALIDATORS = {
  language: new Set(['zh-CN', 'en']),
  composerQuotaWindow: new Set(['both', '5h', 'weekly', 'auto']),
  composerQuotaHaloWindow: new Set(['auto', '5h', 'weekly']),
  composerQuotaHaloTone: new Set(['semantic', 'monochrome']),
  composerIndicatorTone: new Set(['semantic', 'muted']),
  tokenUnit: new Set(['compact', 'exact']),
  currency: new Set(['USD', 'CNY', 'HKD', 'TWD', 'EUR', 'GBP', 'JPY'])
};

export function sanitizeSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
    const def = DEFAULT_SETTINGS[key];
    if (typeof def === 'boolean') {
      if (typeof value === 'boolean') clean[key] = value;
    } else if (ENUM_VALIDATORS[key]) {
      if (typeof value === 'string' && ENUM_VALIDATORS[key].has(value)) clean[key] = value;
    }
  }
  return clean;
}

export function createSettingsStore(dataDir) {
  const filePath = join(dataDir, 'settings.json');
  let current = { ...DEFAULT_SETTINGS };
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      current = { ...DEFAULT_SETTINGS, ...sanitizeSettingsPatch(parsed) };
    } catch {
      current = { ...DEFAULT_SETTINGS };
    }
  }

  const listeners = new Set();

  return {
    path: filePath,
    get() {
      return { ...current };
    },
    set(patch) {
      const clean = sanitizeSettingsPatch(patch);
      if (!Object.keys(clean).length) return { ...current };
      let changed = false;
      for (const [k, v] of Object.entries(clean)) {
        if (current[k] !== v) {
          changed = true;
          break;
        }
      }
      if (!changed) return { ...current };
      current = { ...current, ...clean };
      atomicWriteJson(filePath, current);
      const snapshot = { ...current };
      for (const listener of listeners) {
        try { listener(snapshot); } catch {}
      }
      return snapshot;
    },
    reset() {
      return this.set({ ...DEFAULT_SETTINGS });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}
