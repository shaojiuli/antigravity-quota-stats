#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const BIND_HOST = '127.0.0.1';
const PLUGIN_ID = 'antigravity-quota-stats';
const SIDECAR_ID = 'quota-stats';
const DEFAULT_DATA_DIR =
  process.env.ANTIGRAVITY_SIDECAR_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', PLUGIN_ID, SIDECAR_ID, 'data');

const QUOTA_FAMILY_RULES = [
  { key: 'gemini', label: 'Google Gemini', re: /gemini|google/i, excludeRe: /argon/i },
  { key: 'claude', label: 'Anthropic Claude', re: /claude|anthropic|opus|sonnet|haiku/i },
  { key: 'argon', label: 'Gemini 4 Argon', re: /argon/i },
  { key: 'openai', label: 'OpenAI', re: /openai|\bgpt|codex/i }
];
const QUOTA_WINDOW_ORDER = { '5h': 0, daily: 1, weekly: 2, monthly: 3, other: 4 };
const QUOTA_WINDOW_LABELS = { '5h': '5-hour', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
const QUOTA_DURATION_UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

function classifyQuotaFamilies(...texts) {
  const joined = texts.filter((t) => typeof t === 'string' && t).join(' ');
  if (!joined) return [];
  return QUOTA_FAMILY_RULES.filter((r) => r.re.test(joined) && (!r.excludeRe || !r.excludeRe.test(joined)));
}

function parseQuotaWindowSeconds(windowText) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(windowText || '');
  return m ? Number(m[1]) * QUOTA_DURATION_UNIT_SECONDS[m[2].toLowerCase()] : 0;
}

function classifyQuotaWindow(windowText, ...hints) {
  const seconds = parseQuotaWindowSeconds(windowText);
  if (seconds > 0) {
    if (Math.abs(seconds - 18000) < 60) return { kind: '5h', label: QUOTA_WINDOW_LABELS['5h'] };
    if (Math.abs(seconds - 86400) < 60) return { kind: 'daily', label: QUOTA_WINDOW_LABELS.daily };
    if (Math.abs(seconds - 604800) < 60) return { kind: 'weekly', label: QUOTA_WINDOW_LABELS.weekly };
    const hours = seconds / 3600;
    const label = hours >= 48 && hours % 24 === 0 ? `${hours / 24}-day` : `${Number(hours.toFixed(1))}-hour`;
    return { kind: 'other', label };
  }
  const text = [windowText, ...hints].filter((t) => typeof t === 'string' && t).join(' ').toLowerCase();
  if (/week|7\s*-?\s*d(ay)?\b|168\s*h/.test(text)) return { kind: 'weekly', label: QUOTA_WINDOW_LABELS.weekly };
  if (/(^|[^\d.])5\s*-?\s*h(our|r)?s?\b|five[\s_-]*hour/.test(text)) return { kind: '5h', label: QUOTA_WINDOW_LABELS['5h'] };
  if (/\bdaily\b|\bday\b|24\s*-?\s*h/.test(text)) return { kind: 'daily', label: QUOTA_WINDOW_LABELS.daily };
  if (/month|30\s*-?\s*d/.test(text)) return { kind: 'monthly', label: QUOTA_WINDOW_LABELS.monthly };
  return { kind: 'other', label: '' };
}

function normalizeQuotaBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fraction = Number(raw.remainingFraction);
  const hasFraction = raw.remainingFraction !== undefined && raw.remainingFraction !== null && Number.isFinite(fraction);
  const amount = Number(raw.remainingAmount);
  const hasAmount = raw.remainingAmount !== undefined && raw.remainingAmount !== null && Number.isFinite(amount);
  if (!hasFraction && !hasAmount && !raw.disabled) return null;

  const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
  const bucketId = typeof raw.bucketId === 'string' ? raw.bucketId.trim() : '';
  const windowText = typeof raw.window === 'string' ? raw.window.trim() : '';
  const win = classifyQuotaWindow(windowText, bucketId, displayName);
  const remainingPct = hasFraction ? Math.min(100, Math.max(0, fraction * 100)) : null;
  const resetMs = typeof raw.resetTime === 'string' ? Date.parse(raw.resetTime) || 0 : 0;
  return {
    id: bucketId || displayName || windowText,
    label: displayName,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    windowKind: win.kind,
    windowLabel: win.label || displayName || windowText || 'Quota',
    usedPct: remainingPct === null ? null : Number((100 - remainingPct).toFixed(1)),
    remainingPct: remainingPct === null ? null : Number(remainingPct.toFixed(1)),
    remainingAmount: hasAmount ? amount : null,
    resetMs,
    disabled: Boolean(raw.disabled)
  };
}

function addQuotaBucketToGroup(groupMap, familyRules, fallbackLabel, bucket, explicitKey = '') {
  const rules = Array.isArray(familyRules) ? familyRules : (familyRules ? [familyRules] : []);
  const primaryRule = rules[0] || null;
  const families = rules.map((r) => r.key);
  const key = explicitKey || (primaryRule ? primaryRule.key : (fallbackLabel || 'general').toLowerCase());
  let group = groupMap.get(key);
  if (!group) {
    group = {
      key,
      family: primaryRule ? primaryRule.key : '',
      families,
      label: fallbackLabel || (primaryRule ? primaryRule.label : 'General'),
      description: '',
      buckets: [],
      maxUsedPct: null
    };
    groupMap.set(key, group);
  } else {
    for (const f of families) {
      if (!group.families.includes(f)) group.families.push(f);
    }
  }
  group.buckets.push(bucket);
  return group;
}

function finalizeQuotaGroups(groupMap) {
  const groups = [];
  for (const g of groupMap.values()) {
    if (g.buckets.length === 0) continue;
    g.buckets.sort((a, b) =>
      (QUOTA_WINDOW_ORDER[a.windowKind] ?? 9) - (QUOTA_WINDOW_ORDER[b.windowKind] ?? 9) ||
      (a.resetMs || 0) - (b.resetMs || 0)
    );
    const usedValues = g.buckets.filter((b) => !b.disabled && b.usedPct !== null).map((b) => b.usedPct);
    g.maxUsedPct = usedValues.length > 0 ? Math.max(...usedValues) : null;
    groups.push(g);
  }
  const familyRank = (key) => {
    const idx = QUOTA_FAMILY_RULES.findIndex((r) => r.key === key);
    return idx === -1 ? QUOTA_FAMILY_RULES.length : idx;
  };
  groups.sort((a, b) => {
    const aOrder = typeof a.orderIndex === 'number' ? a.orderIndex : 9999;
    const bOrder = typeof b.orderIndex === 'number' ? b.orderIndex : 9999;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return familyRank(a.family) - familyRank(b.family) || a.label.localeCompare(b.label);
  });
  return groups;
}

function parseUserQuotaSummary(res) {
  if (!res || typeof res !== 'object' || res.error) return null;
  const root = res.response && typeof res.response === 'object' ? res.response : res;
  const groupMap = new Map();

  const rawGroups = Array.isArray(root.groups) ? root.groups : [];
  for (let gi = 0; gi < rawGroups.length; gi++) {
    const g = rawGroups[gi];
    if (!g || typeof g !== 'object') continue;
    const groupLabel = typeof g.displayName === 'string' ? g.displayName.trim() : '';
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const bucketHints = rawBuckets.flatMap((b) => [b && b.displayName, b && b.bucketId]);
    let familyRules = classifyQuotaFamilies(groupLabel);
    if (familyRules.length === 0) familyRules = classifyQuotaFamilies(g.description);
    if (familyRules.length === 0) familyRules = classifyQuotaFamilies(...bucketHints);
    const primaryKey = familyRules[0] ? familyRules[0].key : '';
    const baseKey = primaryKey || (groupLabel ? groupLabel.toLowerCase().replace(/[^a-z0-9_]+/g, '_') : `group_${gi}`);
    const existingGroup = groupMap.get(baseKey);
    const groupKey = (existingGroup && existingGroup.label && groupLabel && existingGroup.label !== groupLabel)
      ? `${baseKey}_${gi}`
      : baseKey;

    for (const rb of rawBuckets) {
      const bucket = normalizeQuotaBucket(rb);
      if (!bucket) continue;
      const group = addQuotaBucketToGroup(groupMap, familyRules, groupLabel, bucket, groupKey);
      if (typeof group.orderIndex !== 'number') group.orderIndex = gi;
      if (!group.description && typeof g.description === 'string') group.description = g.description.trim();
    }
  }

  const rawTopBuckets = Array.isArray(root.buckets) ? root.buckets : [];
  for (const rb of rawTopBuckets) {
    const bucket = normalizeQuotaBucket(rb);
    if (!bucket) continue;
    const familyRules = classifyQuotaFamilies(rb.displayName, rb.bucketId, rb.description);
    const primaryRule = familyRules[0] || null;
    const existing = primaryRule ? groupMap.get(primaryRule.key) : null;
    addQuotaBucketToGroup(groupMap, familyRules, existing ? existing.label : '', bucket);
  }

  return {
    source: 'quota_summary',
    description: typeof root.description === 'string' ? root.description.trim() : '',
    groups: finalizeQuotaGroups(groupMap)
  };
}

function callLanguageServerRpc(method, payload = {}, timeoutMs = 6000) {
  const rawAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !csrf) {
    return Promise.resolve({ error: 'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN' });
  }
  const baseUrl = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
  let urlObj;
  try {
    urlObj = new URL(`/exa.language_server_pb.LanguageServerService/${method}`, baseUrl);
  } catch (err) {
    return Promise.resolve({ error: err.message });
  }
  const bodyBuf = Buffer.from(JSON.stringify(payload || {}), 'utf-8');
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: urlObj.hostname === 'localhost' ? '127.0.0.1' : urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
          'Content-Length': bodyBuf.length
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8').trim();
          if (res.statusCode < 200 || res.statusCode >= 300) {
            resolve({ error: `HTTP ${res.statusCode}: ${raw.slice(0, 300)}`, statusCode: res.statusCode });
            return;
          }
          if (!raw) {
            resolve({});
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve({ error: 'Invalid JSON response from Language Server' });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ error: `Language Server RPC ${method} timed out` });
    });
    req.on('error', (err) => resolve({ error: err.message }));
    req.write(bodyBuf);
    req.end();
  });
}

function safeCompareTokens(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const a = candidate.trim();
  const b = expected.trim();
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHostHeader(hostHeader) {
  if (hostHeader === undefined || hostHeader === '') return true;
  return /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d{1,5})?$/i.test(String(hostHeader).trim());
}

const ALLOWED_CORS_PROTOCOLS = new Set([
  'vscode-file:',
  'vscode-webview:',
  'antigravity:',
  'plugin:',
  'sidecar:',
  'file:'
]);

function isAllowedCorsOrigin(originHeader) {
  if (originHeader === undefined) return true;
  const raw = String(originHeader).trim();
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (ALLOWED_CORS_PROTOCOLS.has(proto)) return true;
  if (proto === 'http:' || proto === 'https:') {
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  }
  return false;
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function rewriteUiHtmlLinks(html, token) {
  const safeJson = JSON.stringify({ token: token || '' })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const bootScript = `<script>window.__SIDECAR_BOOT__=${safeJson};</script>`;
  const preloadTagRe = /<script\b[^>]*\bsrc=(["'])\/preload\.js\1[^>]*><\/script>/i;
  if (preloadTagRe.test(html)) {
    return html.replace(preloadTagRe, (m) => `${bootScript}\n  ${m}`);
  }
  if (html.includes('</head>')) {
    return html.replace('</head>', `${bootScript}\n</head>`);
  }
  return `${bootScript}\n${html}`;
}

class QuotaStatsServer {
  constructor() {
    this.dataDir = DEFAULT_DATA_DIR;
    this.pluginDir = path.resolve(__dirname, '..', '..');
    this.uiHtmlPath = path.join(__dirname, 'ui.html');
    this.serverInfoPath = path.join(this.dataDir, 'server_info.json');
    this.historyPath = path.join(this.pluginDir, 'quota_history.json');
    this.resetGeminiCachePath = path.join(this.pluginDir, 'resetgemini_cache.json');

    const envPort = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || '', 10);
    this.token =
      String(
        process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
        process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
        process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
        process.env.ANTIGRAVITY_SIDECAR_TOKEN ??
        ''
      ).trim() || crypto.randomBytes(16).toString('hex');
    this.port = Number.isFinite(envPort) && envPort > 0 ? envPort : 0;
    this.server = null;
    this.cachedQuota = null;
    this.quotaFetchedAtMs = 0;
    this.quotaFetchPromise = null;
    this.lastQuotaSig = '';
    this.cachedPlanInfo = { planName: '', email: '', userName: '', fetchedAtMs: 0, lastOkMs: 0 };
    this.planFetchPromise = null;
    this._quotaHistory = null;
    this._resetGeminiCache = null;
    this._resetGeminiPromise = null;
    this._lastSuspectedResetFetchMs = 0;
    this._pollTimer = null;
    this._uiCache = { sig: '', html: '' };
  }

  normalizePoolKey(labelOrKey) {
    const s = String(labelOrKey || '').toLowerCase();
    if (/claude|gpt|anthropic|openai/.test(s)) return 'claude';
    return 'gemini';
  }

  localDateKeyFromMs(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  decodeXmlEntities(str) {
    return String(str || '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .trim();
  }

  parseResetGeminiRss(xmlText) {
    const items = [];
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRe.exec(String(xmlText || ''))) !== null) {
      const block = m[1];
      const getTag = (tag) => {
        const tm = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
        return tm ? this.decodeXmlEntities(tm[1]) : '';
      };
      if (getTag('category').toLowerCase() !== 'reset') continue;
      const ts = Date.parse(getTag('pubDate'));
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const title = getTag('title');
      const link = getTag('link');
      const firstLine = getTag('description').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || title;
      items.push({
        ts,
        title: title || 'Gemini Quota Reset',
        link: link || 'https://resetgemini.com/',
        summary: firstLine.slice(0, 140),
        source: 'resetgemini'
      });
    }
    items.sort((a, b) => a.ts - b.ts);
    return items;
  }

  async fetchResetGeminiResets(forceRefresh = false) {
    if (!this._resetGeminiCache) {
      try {
        if (fs.existsSync(this.resetGeminiCachePath)) {
          const parsed = JSON.parse(fs.readFileSync(this.resetGeminiCachePath, 'utf8'));
          if (parsed && Array.isArray(parsed.events)) this._resetGeminiCache = parsed;
        }
      } catch {}
    }
    if (!forceRefresh && this._resetGeminiCache && Array.isArray(this._resetGeminiCache.events)) {
      return this._resetGeminiCache.events;
    }
    if (this._resetGeminiPromise) return this._resetGeminiPromise;
    this._resetGeminiPromise = (async () => {
      try {
        const res = await fetch('https://resetgemini.com/rss.xml', {
          headers: { 'User-Agent': PLUGIN_ID },
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          const events = this.parseResetGeminiRss(await res.text());
          if (events.length > 0) {
            this._resetGeminiCache = { fetchedAtMs: Date.now(), events };
            try { writeJsonAtomic(this.resetGeminiCachePath, this._resetGeminiCache); } catch {}
            return events;
          }
        }
      } catch {} finally {
        this._resetGeminiPromise = null;
      }
      return (this._resetGeminiCache && this._resetGeminiCache.events) || [];
    })();
    return this._resetGeminiPromise;
  }

  computeQuotaGroupSignature(quota) {
    const groups = Array.isArray(quota && quota.groups) ? quota.groups : [];
    if (groups.length === 0) return '';
    return groups.map((g) => {
      const bStr = (Array.isArray(g && g.buckets) ? g.buckets : [])
        .map((b) => `${b.windowKind || b.windowLabel || ''}:${typeof b.remainingPct === 'number' ? b.remainingPct : ''}:${Number(b.resetMs || b.resetAtMs) || 0}`)
        .join(',');
      return `${g.key || ''}|${g.label || ''}|${bStr}`;
    }).join(';');
  }

  refreshUserPlanInfo(maxAgeMs = 120000) {
    if (this.planFetchPromise) return this.planFetchPromise;
    if (maxAgeMs > 0 && this.cachedPlanInfo.fetchedAtMs > 0 && Date.now() - this.cachedPlanInfo.fetchedAtMs < maxAgeMs) {
      return Promise.resolve(this.cachedPlanInfo);
    }
    this.planFetchPromise = (async () => {
      try {
        const res = await callLanguageServerRpc('GetUserStatus', {
          metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' }
        }, 5000);
        const us = res && res.userStatus;
        if (us) {
          const nowMs = Date.now();
          this.cachedPlanInfo = {
            planName: (us.planStatus && us.planStatus.planInfo && us.planStatus.planInfo.planName) || '',
            email: us.email || '',
            userName: us.name || '',
            fetchedAtMs: nowMs,
            lastOkMs: us.email ? nowMs : (this.cachedPlanInfo.lastOkMs || 0)
          };
        } else {
          this.cachedPlanInfo.fetchedAtMs = Date.now();
        }
      } catch {
        this.cachedPlanInfo.fetchedAtMs = Date.now();
      } finally {
        this.planFetchPromise = null;
      }
      return this.cachedPlanInfo;
    })();
    return this.planFetchPromise;
  }

  getQuotaHistoryLatestResetMs(accObj) {
    if (!accObj || !accObj.pools || typeof accObj.pools !== 'object') return 0;
    const gPts = accObj.pools.gemini && Array.isArray(accObj.pools.gemini.points) ? accObj.pools.gemini.points : [];
    if (gPts.length > 0 && Array.isArray(gPts[gPts.length - 1])) {
      return Number(gPts[gPts.length - 1][4]) || 0;
    }
    return 0;
  }

  getQuotaHistoryTotalPoints(accObj) {
    if (!accObj || !accObj.pools || typeof accObj.pools !== 'object') return 0;
    let total = 0;
    for (const p of Object.values(accObj.pools)) {
      if (p && Array.isArray(p.points)) total += p.points.length;
    }
    return total;
  }

  ensureQuotaHistoryLoaded() {
    if (this._quotaHistory) return this._quotaHistory;
    let store = { version: 2, accounts: {} };
    let migratedFromV1 = false;
    try {
      if (fs.existsSync(this.historyPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          if (parsed.version === 2 && parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
            store = parsed;
          } else if (parsed.pools && typeof parsed.pools === 'object') {
            const hasPoints = Object.values(parsed.pools).some((p) => p && Array.isArray(p.points) && p.points.length > 0);
            store = {
              version: 2,
              accounts: hasPoints
                ? {
                    default: {
                      email: 'default',
                      userName: '',
                      planName: '',
                      updatedAtMs: Date.now(),
                      pools: parsed.pools
                    }
                  }
                : {}
            };
            migratedFromV1 = hasPoints;
          }
        }
      }
    } catch {}
    this._quotaHistory = store;
    if (migratedFromV1) this.saveQuotaHistory();
    return store;
  }

  saveQuotaHistory() {
    if (!this._quotaHistory) return;
    try {
      writeJsonAtomic(this.historyPath, this._quotaHistory);
    } catch {}
  }

  recordQuotaHistorySnapshot(quota, planInfo = null) {
    if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) return;
    const store = this.ensureQuotaHistoryLoaded();
    if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
    const now = Date.now();
    const cutoff = now - 180 * 24 * 3600 * 1000;
    const rawEmail = String((planInfo && planInfo.email) || '').trim().toLowerCase();
    const accKeys = Object.keys(store.accounts);

    let accKey = rawEmail;
    if (!accKey) {
      if (accKeys.some((k) => k !== 'default')) return;
      accKey = 'default';
    } else if (accKeys.length === 1 && accKeys[0] === 'default') {
      const geminiGrp = quota.groups.find((g) => g && this.normalizePoolKey(g.key || g.label) === 'gemini');
      const bw = geminiGrp && Array.isArray(geminiGrp.buckets) ? geminiGrp.buckets.find((b) => b && b.windowKind === 'weekly') : null;
      const curRstW = bw && typeof bw.resetMs === 'number' ? bw.resetMs : 0;
      const legacyRstW = this.getQuotaHistoryLatestResetMs(store.accounts.default);
      if (legacyRstW === 0 || (curRstW > 0 && Math.abs(curRstW - legacyRstW) <= 24 * 3600 * 1000)) {
        store.accounts[accKey] = {
          ...store.accounts.default,
          email: accKey,
          userName: String((planInfo && planInfo.userName) || '').trim(),
          planName: String((planInfo && planInfo.planName) || '').trim(),
          updatedAtMs: now
        };
        delete store.accounts.default;
      }
    }

    if (!store.accounts[accKey]) {
      store.accounts[accKey] = {
        email: accKey,
        userName: String((planInfo && planInfo.userName) || '').trim(),
        planName: String((planInfo && planInfo.planName) || '').trim(),
        updatedAtMs: now,
        pools: {}
      };
    }
    const accObj = store.accounts[accKey];
    if (!accObj.pools || typeof accObj.pools !== 'object') accObj.pools = {};
    let changed = false;
    if (planInfo) {
      const nextUser = String(planInfo.userName || '').trim();
      const nextPlan = String(planInfo.planName || '').trim();
      if (nextUser && accObj.userName !== nextUser) { accObj.userName = nextUser; changed = true; }
      if (nextPlan && accObj.planName !== nextPlan) { accObj.planName = nextPlan; changed = true; }
    }

    for (const grp of quota.groups) {
      if (!grp || !Array.isArray(grp.buckets)) continue;
      const pKey = this.normalizePoolKey(grp.key || grp.label);
      const b5 = grp.buckets.find((b) => b && b.windowKind === '5h');
      const bW = grp.buckets.find((b) => b && b.windowKind === 'weekly');
      const rem5 = b5 && typeof b5.remainingPct === 'number' ? Math.round(b5.remainingPct * 10) / 10 : null;
      const remW = bW && typeof bW.remainingPct === 'number' ? Math.round(bW.remainingPct * 10) / 10 : null;
      const rst5 = b5 && typeof b5.resetMs === 'number' ? b5.resetMs : 0;
      const rstW = bW && typeof bW.resetMs === 'number' ? bW.resetMs : 0;
      // Skip single-bucket snapshots (e.g. accidental free-tier fallback)
      if (rem5 === null || remW === null) continue;

      if (!accObj.pools[pKey]) {
        accObj.pools[pKey] = {
          label: grp.label || (pKey === 'claude' ? 'Claude & GPT' : 'Gemini Models'),
          points: []
        };
      }
      const pts = accObj.pools[pKey].points;
      const last = pts.length > 0 ? pts[pts.length - 1] : null;
      const dt = last ? now - (Number(last[0]) || 0) : Infinity;
      const diff5 = last && last[1] !== null ? Math.abs(rem5 - last[1]) : 1;
      const diffW = last && last[2] !== null ? Math.abs(remW - last[2]) : 1;
      const rstShift = last && rstW > 0 && Number(last[4]) > 0 ? Math.abs(rstW - Number(last[4])) > 3600 * 1000 : false;

      if (pKey === 'gemini' && last && typeof last[2] === 'number') {
        const prevW = last[2];
        const suspectedReset = (prevW < 97 && remW >= 98.5 && (remW - prevW >= 4)) ||
          (prevW < 85 && remW >= 88 && (remW - prevW >= 15)) ||
          (rstShift && remW >= 98.5 && prevW < 99);
        if (suspectedReset && (!this._lastSuspectedResetFetchMs || now - this._lastSuspectedResetFetchMs > 5 * 60 * 1000)) {
          this._lastSuspectedResetFetchMs = now;
          void this.fetchResetGeminiResets(true);
        }
      }

      if (!last || dt >= 5 * 60 * 1000 || diff5 >= 0.1 || diffW >= 0.1 || rstShift) {
        pts.push([now, rem5, remW, rst5, rstW]);
        if (pts.length > 100 && pts[0][0] < cutoff) {
          const idx = pts.findIndex((p) => p[0] >= cutoff);
          if (idx > 0) pts.splice(0, idx);
        }
        accObj.updatedAtMs = now;
        changed = true;
      }
    }

    if (changed) this.saveQuotaHistory();
  }

  refreshQuotaSummary({ maxAgeMs = 60000, forceRemote = false } = {}) {
    if (this.quotaFetchPromise) return this.quotaFetchPromise;
    if (Date.now() - this.quotaFetchedAtMs < maxAgeMs) {
      return Promise.resolve(this.cachedQuota);
    }
    this.quotaFetchedAtMs = Date.now();
    this.quotaFetchPromise = (async () => {
      try {
        const res = await callLanguageServerRpc(
          'RetrieveUserQuotaSummary',
          forceRemote ? { forceRefresh: true } : {},
          8000
        );
        const summary = parseUserQuotaSummary(res);
        if (summary && summary.groups.length > 0) {
          this.cachedQuota = { ...summary, fetchedAtMs: Date.now() };
          const nextSig = this.computeQuotaGroupSignature(summary);
          const sigChanged = Boolean(nextSig && nextSig !== this.lastQuotaSig);
          const planAgeMs = Date.now() - (this.cachedPlanInfo.lastOkMs || 0);
          if (forceRemote || sigChanged || !this.cachedPlanInfo.email || planAgeMs > 10000) {
            await this.refreshUserPlanInfo(0);
          }
          const freshPlanAgeMs = Date.now() - (this.cachedPlanInfo.lastOkMs || 0);
          const planFresh = Boolean(this.cachedPlanInfo.email && freshPlanAgeMs <= 15000);
          if (planFresh) this.lastQuotaSig = nextSig;
          this.recordQuotaHistorySnapshot(summary, planFresh ? this.cachedPlanInfo : null);
        }
      } catch {} finally {
        this.quotaFetchedAtMs = Date.now();
        this.quotaFetchPromise = null;
      }
      return this.cachedQuota;
    })();
    return this.quotaFetchPromise;
  }

  cleanQuotaSeriesGlitches(points) {
    if (!Array.isArray(points) || points.length === 0) return [];
    const valid = points.filter((p) => Array.isArray(p) && typeof p[1] === 'number' && typeof p[2] === 'number');
    if (valid.length < 3) return valid;
    const out = [];
    for (let i = 0; i < valid.length; i++) {
      const cur = valid[i];
      const prev = out.length > 0 ? out[out.length - 1] : null;
      const next = i + 1 < valid.length ? valid[i + 1] : null;
      if (prev && next) {
        const jumpedUp = (cur[2] - prev[2] >= 5) && cur[2] >= 98.5;
        const droppedBack = Math.abs(next[2] - prev[2]) <= 3.5 && (next[0] - cur[0] <= 20 * 60 * 1000);
        if (jumpedUp && droppedBack) continue;
      }
      out.push(cur);
    }
    return out;
  }

  detectQuotaResetEvents(points) {
    const resets = [];
    const cleaned = this.cleanQuotaSeriesGlitches(points);
    if (!Array.isArray(cleaned) || cleaned.length < 2) return resets;
    let lastCycleStartMs = 0;
    let lastResetTs = 0;
    let cycleMinWeek = 100;
    let prevRemW = null;
    let prevExpectedResetMs = 0;

    for (let i = 0; i < cleaned.length; i++) {
      const [ts, , remW, , rstW] = cleaned[i];
      if (typeof remW !== 'number') continue;
      if (lastCycleStartMs === 0) {
        lastCycleStartMs = ts;
        cycleMinWeek = remW;
      } else if (remW < cycleMinWeek) {
        cycleMinWeek = remW;
      }

      const jumpedToFull = prevRemW !== null && (
        (prevRemW < 97 && remW >= 98.5 && (remW - prevRemW >= 4)) ||
        (prevRemW < 85 && remW >= 88 && (remW - prevRemW >= 15))
      );
      const expectedShiftToFull = prevExpectedResetMs > 0 && rstW > 0 && (rstW - prevExpectedResetMs > 24 * 3600 * 1000) && remW >= 98.5 && prevRemW !== null && prevRemW < 99;

      if ((jumpedToFull || expectedShiftToFull) && (!lastResetTs || (ts - lastResetTs >= 6 * 3600 * 1000))) {
        let snappedBack = false;
        for (let j = i + 1; j < cleaned.length && (cleaned[j][0] - ts) <= 45 * 60 * 1000; j++) {
          if (typeof cleaned[j][2] === 'number' && Math.abs(cleaned[j][2] - prevRemW) <= 3.5) {
            snappedBack = true;
            break;
          }
        }
        if (snappedBack) {
          prevRemW = remW;
          continue;
        }
        const elapsedMs = lastCycleStartMs > 0 ? Math.max(0, ts - lastCycleStartMs) : 0;
        let isSudden = false;
        if (prevExpectedResetMs > 0 && ts < prevExpectedResetMs - 3 * 3600 * 1000) isSudden = true;
        else if (elapsedMs > 0 && elapsedMs < 6.2 * 24 * 3600 * 1000 && resets.length > 0) isSudden = true;
        else if (elapsedMs > 0 && elapsedMs < 5.5 * 24 * 3600 * 1000 && cycleMinWeek < 85) isSudden = true;

        resets.push({ ts, type: isSudden ? 'sudden' : 'weekly', fromPct: prevRemW, toPct: remW, elapsedMs, expectedResetMs: prevExpectedResetMs || 0 });
        lastCycleStartMs = ts;
        lastResetTs = ts;
        cycleMinWeek = remW;
      }

      prevRemW = remW;
      if (rstW > 0) prevExpectedResetMs = rstW;
    }
    return resets;
  }

  calcFiveHDropForPoints(pts) {
    let drop = 0;
    let low5 = null;
    for (const p of pts) {
      const r5 = typeof p[1] === 'number' ? p[1] : null;
      if (r5 === null) continue;
      if (low5 === null) low5 = r5;
      else if (r5 < low5) {
        drop += (low5 - r5);
        low5 = r5;
      } else if (r5 - low5 >= 3) {
        low5 = r5;
      }
    }
    return Math.round(drop * 10) / 10;
  }

  buildQuotaDailyTimeline(allPts, allResets) {
    if (!Array.isArray(allPts) || allPts.length === 0) return [];
    const firstTs = allPts[0][0];
    const lastTs = Math.max(Date.now(), allPts[allPts.length - 1][0]);
    const ptsByDate = new Map();
    for (const p of allPts) {
      const dk = this.localDateKeyFromMs(p[0]);
      if (!ptsByDate.has(dk)) ptsByDate.set(dk, []);
      ptsByDate.get(dk).push(p);
    }
    const relevantResets = (Array.isArray(allResets) ? allResets : [])
      .filter((r) => r && (r.observedTs || r.ts) >= firstTs)
      .sort((a, b) => (a.observedTs || a.ts) - (b.observedTs || b.ts));
    const resetsByDate = new Map();
    for (const r of relevantResets) {
      const effTs = r.observedTs || r.ts;
      const dk = this.localDateKeyFromMs(effTs);
      if (!resetsByDate.has(dk)) resetsByDate.set(dk, []);
      resetsByDate.get(dk).push({ ...r, effTs });
    }

    const itemsAsc = [];
    const curDay = new Date(firstTs);
    curDay.setHours(0, 0, 0, 0);
    const endDay = new Date(lastTs);
    endDay.setHours(0, 0, 0, 0);
    let carryRemW = typeof allPts[0][2] === 'number' ? allPts[0][2] : 100;
    const round1 = (v) => Math.round(v * 10) / 10;

    while (curDay.getTime() <= endDay.getTime()) {
      const dk = this.localDateKeyFromMs(curDay.getTime());
      const dayPts = ptsByDate.get(dk) || [];
      const dayResets = resetsByDate.get(dk) || [];

      if (dayResets.length === 0) {
        const startRem = round1(carryRemW);
        let minDayW = startRem;
        for (const p of dayPts) {
          if (typeof p[2] === 'number' && p[2] < minDayW) minDayW = p[2];
        }
        const endRem = round1(Math.max(0, Math.min(startRem, minDayW)));
        itemsAsc.push({
          kind: 'day',
          dateKey: dk,
          label: dk.slice(5).replace('-', '/'),
          startRem,
          endRem,
          usedWeek: round1(Math.max(0, startRem - endRem)),
          used5h: this.calcFiveHDropForPoints(dayPts),
          hasData: dayPts.length > 0
        });
        carryRemW = endRem;
      } else {
        let cursorIdx = 0;
        for (const r of dayResets) {
          const beforePts = [];
          while (cursorIdx < dayPts.length && dayPts[cursorIdx][0] < r.effTs) {
            beforePts.push(dayPts[cursorIdx]);
            cursorIdx += 1;
          }
          if (beforePts.length > 0) {
            const startRem = round1(carryRemW);
            let minSegW = startRem;
            for (const p of beforePts) {
              if (typeof p[2] === 'number' && p[2] < minSegW) minSegW = p[2];
            }
            const endRem = round1(Math.max(0, Math.min(startRem, minSegW)));
            itemsAsc.push({
              kind: 'day',
              dateKey: dk,
              label: dk.slice(5).replace('-', '/') + ' 重置前',
              startRem,
              endRem,
              usedWeek: round1(Math.max(0, startRem - endRem)),
              used5h: this.calcFiveHDropForPoints(beforePts),
              hasData: true
            });
            carryRemW = endRem;
          }
          itemsAsc.push({
            kind: 'reset',
            dateKey: dk,
            ts: r.ts,
            type: r.type,
            source: r.source || 'local',
            title: r.title || '',
            summary: r.summary || '',
            link: r.link || '',
            fromPct: typeof r.fromPct === 'number' ? round1(r.fromPct) : round1(carryRemW),
            toPct: typeof r.toPct === 'number' ? round1(r.toPct) : 100,
            elapsedMs: r.elapsedMs || 0
          });
          carryRemW = 100;
        }
        const afterPts = dayPts.slice(cursorIdx);
        let minAfterW = 100;
        for (const p of afterPts) {
          if (typeof p[2] === 'number' && p[2] < minAfterW) minAfterW = p[2];
        }
        const endRem = round1(Math.max(0, Math.min(100, minAfterW)));
        itemsAsc.push({
          kind: 'day',
          dateKey: dk,
          label: dk.slice(5).replace('-', '/') + ' 重置后',
          startRem: 100,
          endRem,
          usedWeek: round1(Math.max(0, 100 - endRem)),
          used5h: this.calcFiveHDropForPoints(afterPts),
          hasData: afterPts.length > 0
        });
        carryRemW = endRem;
      }
      curDay.setDate(curDay.getDate() + 1);
    }
    return itemsAsc.reverse();
  }

  buildQuotaWeeklyTimeline(allPts, allResets) {
    if (!Array.isArray(allPts) || allPts.length === 0) return [];
    const firstTs = allPts[0][0];
    const relevantResets = (Array.isArray(allResets) ? allResets : [])
      .filter((r) => r && (r.observedTs || r.ts) > firstTs)
      .sort((a, b) => (a.observedTs || a.ts) - (b.observedTs || b.ts));

    const itemsAsc = [];
    const round1 = (v) => Math.round(v * 10) / 10;
    let segStartIdx = 0;
    let segStartRem = typeof allPts[0][2] === 'number' ? allPts[0][2] : 100;

    const pushCycle = (pts, startRem, isCurrent) => {
      if (!pts.length) return;
      const startDk = this.localDateKeyFromMs(pts[0][0]);
      const endDk = this.localDateKeyFromMs(pts[pts.length - 1][0]);
      let minW = startRem;
      for (const p of pts) {
        if (typeof p[2] === 'number' && p[2] < minW) minW = p[2];
      }
      const endRem = round1(Math.max(0, Math.min(startRem, minW)));
      itemsAsc.push({
        kind: 'week',
        dateKey: endDk,
        label: startDk.slice(5).replace('-', '/') + ' ~ ' + endDk.slice(5).replace('-', '/') + (isCurrent ? ' (当前)' : ''),
        startRem: round1(startRem),
        endRem,
        usedWeek: round1(Math.max(0, startRem - endRem)),
        used5h: this.calcFiveHDropForPoints(pts),
        hasData: true
      });
    };

    for (const r of relevantResets) {
      const effTs = r.observedTs || r.ts;
      const beforePts = [];
      while (segStartIdx < allPts.length && allPts[segStartIdx][0] < effTs) {
        beforePts.push(allPts[segStartIdx]);
        segStartIdx += 1;
      }
      pushCycle(beforePts, segStartRem, false);
      itemsAsc.push({
        kind: 'reset',
        dateKey: this.localDateKeyFromMs(r.ts),
        ts: r.ts,
        type: r.type,
        source: r.source || 'local',
        title: r.title || '',
        summary: r.summary || '',
        link: r.link || '',
        fromPct: typeof r.fromPct === 'number' ? round1(r.fromPct) : null,
        toPct: typeof r.toPct === 'number' ? round1(r.toPct) : 100,
        elapsedMs: r.elapsedMs || 0
      });
      segStartRem = 100;
    }
    pushCycle(allPts.slice(segStartIdx), segStartRem, true);
    return itemsAsc.reverse();
  }

  async handleQuotaHistoryRequest(query = {}) {
    const store = this.ensureQuotaHistoryLoaded();
    const accountsMap = (store.accounts && typeof store.accounts === 'object') ? store.accounts : {};
    const activeEmail = String((this.cachedPlanInfo && this.cachedPlanInfo.email) || '').trim().toLowerCase();
    const accountKeysSet = new Set(Object.keys(accountsMap));
    if (activeEmail) accountKeysSet.add(activeEmail);
    const accountsList = [...accountKeysSet]
      .filter(Boolean)
      .map((k) => {
        const a = accountsMap[k];
        return {
          email: k,
          userName: (a && a.userName) || (k === activeEmail && this.cachedPlanInfo ? this.cachedPlanInfo.userName || '' : ''),
          planName: (a && a.planName) || (k === activeEmail && this.cachedPlanInfo ? this.cachedPlanInfo.planName || '' : ''),
          updatedAtMs: (a && Number(a.updatedAtMs)) || (k === activeEmail ? Date.now() : 0),
          isActive: Boolean(activeEmail && k === activeEmail),
          totalPoints: this.getQuotaHistoryTotalPoints(a)
        };
      })
      .sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return b.updatedAtMs - a.updatedAtMs;
      });

    const requestedAccRaw = String(query.account || '').trim().toLowerCase();
    let reqAccount = '';
    if (requestedAccRaw && accountKeysSet.has(requestedAccRaw)) {
      reqAccount = requestedAccRaw;
    } else if (activeEmail && accountKeysSet.has(activeEmail)) {
      reqAccount = activeEmail;
    } else if (accountsList.length > 0) {
      reqAccount = accountsList[0].email;
    } else {
      reqAccount = 'default';
    }
    const isActiveAccount = activeEmail ? (reqAccount === activeEmail) : (accountsList.length <= 1);
    const activeAccObj = accountsMap[reqAccount] || { email: reqAccount, pools: {} };
    const poolsMap = (activeAccObj.pools && typeof activeAccObj.pools === 'object') ? activeAccObj.pools : {};

    const rawRange = String(query.range || '7d');
    const normRange = { today: '24h', week: '7d', month: '30d' }[rawRange] || rawRange;
    const range = new Set(['cycle', '24h', '7d', '14d', '30d', 'all', 'custom']).has(normRange) ? normRange : '7d';
    const poolKeys = Object.keys(poolsMap);
    const reqPool = this.normalizePoolKey(query.pool || (poolKeys.includes('gemini') ? 'gemini' : (poolKeys[0] || 'gemini')));
    const poolObj = poolsMap[reqPool] || { label: reqPool === 'claude' ? 'Claude & GPT' : 'Gemini Models', points: [] };
    const allPts = this.cleanQuotaSeriesGlitches(Array.isArray(poolObj.points) ? poolObj.points : []);

    const now = Date.now();
    const localResets = this.detectQuotaResetEvents(allPts);
    const officialEvents = reqPool === 'gemini' ? await this.fetchResetGeminiResets(false) : [];

    const activeGrp = isActiveAccount && this.cachedQuota && Array.isArray(this.cachedQuota.groups)
      ? this.cachedQuota.groups.find((g) => this.normalizePoolKey(g.key || g.label) === reqPool)
      : null;
    const b5 = activeGrp && Array.isArray(activeGrp.buckets) ? activeGrp.buckets.find((b) => b.windowKind === '5h') : null;
    const bW = activeGrp && Array.isArray(activeGrp.buckets) ? activeGrp.buckets.find((b) => b.windowKind === 'weekly') : null;
    const lastPt = allPts.length > 0 ? allPts[allPts.length - 1] : null;
    const curResetWeekMs = bW && typeof bW.resetMs === 'number'
      ? bW.resetMs
      : (lastPt ? (Number(lastPt[4]) || 0) : 0);

    let windowStartMs = now - 7 * 24 * 3600 * 1000;
    let windowEndMs = now;
    if (range === 'cycle') {
      const lastLocalResetTs = localResets.length > 0 ? localResets[localResets.length - 1].ts : 0;
      const cycleFromReset = curResetWeekMs > now ? (curResetWeekMs - 7 * 24 * 3600 * 1000) : 0;
      windowStartMs = Math.max(lastLocalResetTs, cycleFromReset) || (now - 7 * 24 * 3600 * 1000);
    } else if (range === '24h') {
      windowStartMs = now - 24 * 3600 * 1000;
    } else if (range === '14d') {
      windowStartMs = now - 14 * 24 * 3600 * 1000;
    } else if (range === '30d') {
      windowStartMs = now - 30 * 24 * 3600 * 1000;
    } else if (range === 'all') {
      windowStartMs = allPts.length > 0 ? allPts[0][0] : (now - 30 * 24 * 3600 * 1000);
    } else if (range === 'custom') {
      const s = Number(query.startMs);
      const e = Number(query.endMs);
      if (Number.isFinite(s) && s > 0) windowStartMs = s;
      if (Number.isFinite(e) && e > windowStartMs) windowEndMs = Math.min(now, e);
    }

    const mergedResets = [];
    const matchedOfficialIdx = new Set();
    for (const lr of localResets) {
      let matched = null;
      for (let oi = 0; oi < officialEvents.length; oi++) {
        if (matchedOfficialIdx.has(oi)) continue;
        const oe = officialEvents[oi];
        if (lr.ts >= oe.ts - 6 * 3600 * 1000 && lr.ts <= oe.ts + 36 * 3600 * 1000) {
          matched = oe;
          matchedOfficialIdx.add(oi);
          break;
        }
      }
      if (matched) {
        mergedResets.push({
          ts: matched.ts,
          observedTs: lr.ts,
          type: 'sudden',
          source: 'resetgemini',
          title: matched.title,
          summary: matched.summary,
          link: matched.link,
          fromPct: lr.fromPct,
          toPct: lr.toPct,
          elapsedMs: lr.elapsedMs
        });
      } else {
        mergedResets.push({ ...lr, source: 'local' });
      }
    }
    for (let oi = 0; oi < officialEvents.length; oi++) {
      if (matchedOfficialIdx.has(oi)) continue;
      const oe = officialEvents[oi];
      if (oe.ts >= windowStartMs && oe.ts <= windowEndMs) {
        mergedResets.push({
          ts: oe.ts,
          type: 'sudden',
          source: 'resetgemini',
          title: oe.title,
          summary: oe.summary,
          link: oe.link,
          fromPct: null,
          toPct: 100,
          elapsedMs: 0
        });
      }
    }
    mergedResets.sort((a, b) => a.ts - b.ts);

    const inWindow = allPts.filter((p) => p[0] >= windowStartMs && p[0] <= windowEndMs);
    const prevBefore = range === 'cycle' ? [] : allPts.filter((p) => p[0] < windowStartMs).slice(-1);
    const seriesRaw = prevBefore.length > 0 && inWindow.length > 0
      ? [[windowStartMs, prevBefore[0][1], prevBefore[0][2], prevBefore[0][3], prevBefore[0][4]], ...inWindow]
      : inWindow;

    const windowResets = mergedResets.filter((r) => r.ts >= windowStartMs && r.ts <= windowEndMs);
    const resetTsSet = new Set();
    for (const r of windowResets) {
      resetTsSet.add(r.ts);
      if (r.observedTs) resetTsSet.add(r.observedTs);
    }

    let weekDropTotal = 0;
    let fiveHDropTotal = 0;
    let minWeek = null;
    let peak5hUsed = 0;
    let runningLowW = null;
    let runningLow5 = null;
    for (const p of seriesRaw) {
      const ts = p[0];
      const r5 = typeof p[1] === 'number' ? p[1] : null;
      const rW = typeof p[2] === 'number' ? p[2] : null;
      if (rW !== null) {
        if (minWeek === null || rW < minWeek) minWeek = rW;
        if (resetTsSet.has(ts)) {
          if (rW < 100) weekDropTotal += (100 - rW);
          runningLowW = rW;
        } else if (runningLowW === null) {
          runningLowW = rW;
        } else if (rW < runningLowW) {
          weekDropTotal += (runningLowW - rW);
          runningLowW = rW;
        }
      }
      if (r5 !== null) {
        const used5 = Math.max(0, 100 - r5);
        if (used5 > peak5hUsed) peak5hUsed = used5;
        if (runningLow5 === null) runningLow5 = r5;
        else if (r5 < runningLow5) {
          fiveHDropTotal += (runningLow5 - r5);
          runningLow5 = r5;
        } else if (r5 - runningLow5 >= 3) {
          runningLow5 = r5;
        }
      }
    }

    let sampled = seriesRaw;
    const maxPts = 180;
    if (seriesRaw.length > maxPts) {
      const step = (seriesRaw.length - 1) / (maxPts - 1);
      const keep = new Set([0, seriesRaw.length - 1]);
      for (let k = 0; k < maxPts; k++) keep.add(Math.round(k * step));
      for (let i = 0; i < seriesRaw.length; i++) {
        if (resetTsSet.has(seriesRaw[i][0])) {
          keep.add(i);
          if (i > 0) keep.add(i - 1);
        }
      }
      sampled = [...keep].sort((a, b) => a - b).map((i) => seriesRaw[i]);
    }

    return {
      ok: true,
      account: reqAccount,
      activeAccount: activeEmail,
      isActiveAccount,
      accounts: accountsList,
      pool: reqPool,
      poolLabel: poolObj.label || reqPool,
      pools: (poolKeys.length > 0 ? poolKeys : ['gemini']).map((k) => ({
        key: k,
        label: (poolsMap[k] && poolsMap[k].label) || k,
        count: (poolsMap[k] && Array.isArray(poolsMap[k].points)) ? poolsMap[k].points.length : 0
      })),
      range,
      windowStartMs,
      windowEndMs,
      earliestTs: allPts.length > 0 ? allPts[0][0] : 0,
      totalStoredPoints: allPts.length,
      current: {
        rem5h: b5 && typeof b5.remainingPct === 'number' ? b5.remainingPct : (lastPt ? lastPt[1] : null),
        remWeek: bW && typeof bW.remainingPct === 'number' ? bW.remainingPct : (lastPt ? lastPt[2] : null),
        reset5hMs: b5 && typeof b5.resetMs === 'number' ? b5.resetMs : (lastPt ? (Number(lastPt[3]) || 0) : 0),
        resetWeekMs: bW && typeof bW.resetMs === 'number' ? bW.resetMs : (lastPt ? (Number(lastPt[4]) || 0) : 0)
      },
      summary: {
        weekDropTotal: Math.round(weekDropTotal * 10) / 10,
        fiveHDropTotal: Math.round(fiveHDropTotal * 10) / 10,
        minWeek: minWeek !== null ? Math.round(minWeek * 10) / 10 : null,
        peak5hUsed: Math.round(peak5hUsed * 10) / 10,
        weeklyResetCount: windowResets.filter((r) => r.type === 'weekly').length,
        suddenResetCount: windowResets.filter((r) => r.type === 'sudden').length
      },
      points: sampled.map((p) => ({ ts: p[0], rem5h: p[1], remWeek: p[2] })),
      resets: windowResets,
      allResetsCount: mergedResets.length,
      dailyTimeline: this.buildQuotaDailyTimeline(allPts, mergedResets),
      weeklyTimeline: this.buildQuotaWeeklyTimeline(allPts, mergedResets)
    };
  }

  validateToken(req, query) {
    if (!this.token) return true;
    const headerTok = req.headers['x-sidecar-token'];
    if (typeof headerTok === 'string' && safeCompareTokens(headerTok, this.token)) return true;
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
      if (safeCompareTokens(auth.replace(/^Bearer\s+/i, ''), this.token)) return true;
    }
    if (query && typeof query.token === 'string' && safeCompareTokens(query.token, this.token)) return true;
    return false;
  }

  readUiHtml() {
    const st = fs.statSync(this.uiHtmlPath);
    const sig = `${st.mtimeMs}:${st.size}`;
    if (this._uiCache.sig !== sig) {
      this._uiCache = { sig, html: fs.readFileSync(this.uiHtmlPath, 'utf8') };
    }
    return this._uiCache.html;
  }

  async handleRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    const origin = req.headers.origin;
    if (!isAllowedCorsOrigin(origin)) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${BIND_HOST}:${this.port || 80}`);
    const pathname = urlObj.pathname;
    const query = Object.fromEntries(urlObj.searchParams.entries());

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, plugin: PLUGIN_ID, port: this.port });
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      const preloadJs = `(function(){
  if (window.__aqsPreloadLoaded) return;
  window.__aqsPreloadLoaded = true;
  window.addEventListener('message', function(ev) {
    if (ev && ev.data && ev.data.type === 'theme-change' && ev.data.payload && ev.data.payload.cssVariables) {
      var vars = ev.data.payload.cssVariables;
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) {
          document.documentElement.style.setProperty(k, vars[k]);
        }
      }
      try { sessionStorage.setItem('__aqs_theme_vars__', JSON.stringify(vars)); } catch (e) {}
      if (typeof window.__aqsSyncTheme === 'function') window.__aqsSyncTheme();
    }
  });
})();`;
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(preloadJs);
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
      try {
        const html = rewriteUiHtmlLinks(this.readUiHtml(), this.token);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/quota-history') {
      if (!this.validateToken(req, query)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      const forceRefresh = query.refresh === '1';
      await this.refreshQuotaSummary({ maxAgeMs: forceRefresh ? 4000 : 60000, forceRemote: forceRefresh });
      const payload = await this.handleQuotaHistoryRequest(query);
      sendJson(res, 200, payload);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async start() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = srv;
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(this.port, BIND_HOST, () => {
        const addr = srv.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        try {
          writeJsonAtomic(this.serverInfoPath, {
            host: BIND_HOST,
            port: this.port,
            token: this.token,
            pid: process.pid
          });
        } catch {}
        void this.fetchResetGeminiResets(true);
        void this.refreshQuotaSummary({ maxAgeMs: 0 });
        this._pollTimer = setInterval(() => {
          void this.refreshQuotaSummary({ maxAgeMs: 55000 });
        }, 60000);
        this._pollTimer.unref?.();
        resolve();
      });
    });
  }

  async stop() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    try { fs.rmSync(this.serverInfoPath, { force: true }); } catch {}
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

if (require.main === module) {
  const instance = new QuotaStatsServer();
  instance.start().catch((err) => {
    console.error(`[${PLUGIN_ID}] Fatal startup error:`, err);
    process.exit(1);
  });
  const shutdown = () => {
    instance.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { QuotaStatsServer, parseUserQuotaSummary };
