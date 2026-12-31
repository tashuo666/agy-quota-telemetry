// Official Standard API pricing table (USD per 1M tokens).
// Output includes thinking tokens. Derived from upstream agy-powertools (MIT).
export const DEFAULT_PRICING_RATES = Object.freeze([
  Object.freeze({ model: 'gemini-carbon', input: 4, cache: 0.2, output: 20 }),
  Object.freeze({ model: 'gemini-argon', input: 4, cache: 0.2, output: 20 }),
  Object.freeze({ model: 'gemini-neon', input: 3, cache: 0.15, output: 15 }),
  Object.freeze({ model: 'gemini-hydrogen', input: 1.5, cache: 0.075, output: 7.5 }),
  Object.freeze({ model: 'gemini-helium', input: 1.5, cache: 0.075, output: 7.5 }),
  Object.freeze({ model: 'gemini-3.1-pro', input: 2, cache: 0.2, output: 12 }),
  Object.freeze({ model: 'gemini-3-pro', input: 1.25, cache: 0.125, output: 10 }),
  Object.freeze({ model: 'gemini-2.5-pro', input: 1.25, cache: 0.125, output: 10 }),
  Object.freeze({ model: 'gemini-3-flash', input: 0.3, cache: 0.03, output: 2.5 }),
  Object.freeze({ model: 'gemini-2.5-flash', input: 0.3, cache: 0.03, output: 2.5 }),
  Object.freeze({ model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20 }),
  Object.freeze({ model: 'claude-sonnet-5-5', input: 2, cache: 0.1, output: 10 }),
  Object.freeze({ model: 'claude-opus-4-6', input: 5, cache: 0.5, output: 25 }),
  Object.freeze({ model: 'claude-opus-4-5', input: 5, cache: 0.5, output: 25 }),
  Object.freeze({ model: 'claude-sonnet-4-6', input: 3, cache: 0.3, output: 15 }),
  Object.freeze({ model: 'claude-sonnet-4-5', input: 3, cache: 0.3, output: 15 }),
  Object.freeze({ model: 'claude-haiku-4-5', input: 1, cache: 0.1, output: 5 })
]);

export const CURRENCY_META = Object.freeze({
  USD: Object.freeze({ code: 'USD', symbol: '$', decimals: 2, rate: 1, label: 'USD ($)' }),
  CNY: Object.freeze({ code: 'CNY', symbol: '¥', decimals: 2, rate: 6.7, label: 'CNY (¥)' }),
  HKD: Object.freeze({ code: 'HKD', symbol: 'HK$', decimals: 2, rate: 7.8, label: 'HKD (HK$)' }),
  TWD: Object.freeze({ code: 'TWD', symbol: 'NT$', decimals: 2, rate: 32.5, label: 'TWD (NT$)' }),
  EUR: Object.freeze({ code: 'EUR', symbol: '€', decimals: 2, rate: 0.92, label: 'EUR (€)' }),
  GBP: Object.freeze({ code: 'GBP', symbol: '£', decimals: 2, rate: 0.79, label: 'GBP (£)' }),
  JPY: Object.freeze({ code: 'JPY', symbol: '¥', decimals: 0, rate: 150, label: 'JPY (¥)' })
});

export const CURRENCIES = Object.freeze(Object.keys(CURRENCY_META));

export function modelKey(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

export function pricingKey(request) {
  const raw = String(request?.model || '').trim();
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) return 'gemini-hydrogen';
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/helium/i.test(raw)) return 'gemini-helium';
    if (/hydrogen/i.test(raw)) return 'gemini-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-neon';
    if (/argon/i.test(raw)) return 'gemini-argon';
    if (/carbon/i.test(raw)) return 'gemini-carbon';
    if (request?.role === 'execution') return 'gemini-hydrogen';
    return 'gemini-carbon';
  }
  return modelKey(raw);
}

function findRateByKey(key, rates) {
  if (!key) return null;
  let rate = rates.find(candidate => key === candidate.model);
  if (!rate) {
    for (const candidate of rates) {
      if (key.startsWith(`${candidate.model}-`) && (!rate || candidate.model.length > rate.model.length)) {
        rate = candidate;
      }
    }
  }
  return rate || null;
}

export function resolveActiveRate(request, rates = DEFAULT_PRICING_RATES) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const key = pricingKey(request);
  let rate = findRateByKey(key, rates);
  if (!rate) {
    if (/^gemini-4-[a-z]/.test(key)) {
      rate = findRateByKey(`gemini-${key.slice('gemini-4-'.length)}`, rates);
    } else if (/^gemini-(?!\d)[a-z]/.test(key)) {
      rate = findRateByKey(`gemini-4-${key.slice('gemini-'.length)}`, rates);
    }
  }
  return rate || null;
}

const finiteTokens = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function estimateRequestCostUsd(request, rates = DEFAULT_PRICING_RATES) {
  const active = resolveActiveRate(request, rates);
  if (!active) return null;
  const cost = (
    finiteTokens(request.inputTokens) * active.input +
    finiteTokens(request.cacheReadTokens) * active.cache +
    finiteTokens(request.outputTokens) * active.output
  ) / 1e6;
  return Number.isFinite(cost) ? cost : null;
}

export function estimateRequestsCostUsd(requests = [], rates = DEFAULT_PRICING_RATES) {
  if (!Array.isArray(requests) || !requests.length) return null;
  let total = 0;
  let priced = 0;
  for (const request of requests) {
    const cost = estimateRequestCostUsd(request, rates);
    if (cost != null) {
      total += cost;
      priced++;
    }
  }
  return priced > 0 && Number.isFinite(total) ? total : null;
}

export function estimateCacheSavingsUsd(requests = [], rates = DEFAULT_PRICING_RATES) {
  if (!Array.isArray(requests) || !requests.length) return 0;
  let savings = 0;
  for (const request of requests) {
    const cacheRead = finiteTokens(request?.cacheReadTokens);
    if (cacheRead <= 0) continue;
    const active = resolveActiveRate(request, rates);
    if (!active || !Number.isFinite(active.input) || !Number.isFinite(active.cache)) continue;
    const delta = Math.max(0, active.input - active.cache);
    if (delta > 0) savings += cacheRead * delta / 1e6;
  }
  return Number.isFinite(savings) && savings > 0 ? savings : 0;
}

function stripTrailingZero(s) {
  return s.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
}

export function formatCurrency(usdValue, currency = 'USD') {
  if (usdValue == null || !Number.isFinite(Number(usdValue))) return '-';
  const code = Object.hasOwn(CURRENCY_META, currency) ? currency : 'USD';
  const meta = CURRENCY_META[code];
  const amt = Number(usdValue) * meta.rate;
  const abs = Math.abs(amt);
  const sign = amt < 0 ? '-' : '';
  const sym = meta.symbol;
  if (meta.decimals === 0) {
    if (abs === 0) return `${sym}0`;
    if (abs >= 1) return `${sign}${sym}${Math.round(abs).toLocaleString('en-US')}`;
    if (abs >= 0.01) return `${sign}${sym}${stripTrailingZero(abs.toFixed(2))}`;
    return `${sign}< ${sym}0.01`;
  }
  return `${sign}${sym}${abs.toFixed(abs !== 0 && abs < 0.01 ? 4 : 2)}`;
}
