// Shared helpers inlined into n8n Code nodes by workflows/src/build.mjs.
// Keep this file dependency-free: it runs inside n8n's Code-node sandbox.

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata is UTC+05:30, no DST
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function istParts(date) {
  const d = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), day: d.getUTCDate(), dow: d.getUTCDay() };
}

// A Date at hour:minute IST, `addDays` calendar days after `base` (in IST).
function istAt(base, addDays, hour, minute) {
  const p = istParts(base);
  return new Date(Date.UTC(p.y, p.m, p.day + addDays, hour, minute || 0) - IST_OFFSET_MS);
}

// Never create a task that is already overdue: a due time in the past
// becomes one hour from now.
function notPast(date, nowMs) {
  const t = new Date(date).getTime();
  return t > nowMs ? new Date(t) : new Date(nowMs + 60 * 60 * 1000);
}

function istWeekday(date) {
  return WEEKDAYS[istParts(date).dow];
}

// "Wed 26 Nov"
function istShortDate(date) {
  const p = istParts(date);
  return `${WEEKDAYS[p.dow]} ${p.day} ${MONTHS[p.m]}`;
}

// "10 Dec 2026"
function istLongDate(date) {
  const p = istParts(date);
  return `${p.day} ${MONTHS[p.m]} ${p.y}`;
}

// "2026-12-10" (IST calendar date)
function istIsoDate(date) {
  const p = istParts(date);
  return `${p.y}-${String(p.m + 1).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function toNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseTime(v) {
  if (v === null || v === undefined || v === '') return null;
  const asNum = Number(v);
  const t = Number.isFinite(asNum) && /^\d+$/.test(String(v)) ? asNum : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

// Indian digit grouping without relying on ICU: 360000 -> "3,60,000"
function groupIndian(n) {
  const neg = n < 0;
  const s = String(Math.round(Math.abs(n)));
  if (s.length <= 3) return (neg ? '-' : '') + s;
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return (neg ? '-' : '') + rest + ',' + last3;
}

function formatINR(n) {
  return '₹' + groupIndian(n);
}

// Short form for digests: ₹1.2L, ₹85K, ₹1.5Cr
function formatINRShort(n) {
  const trim = (x) => x.toFixed(1).replace(/\.0$/, '');
  if (n >= 1e7) return '₹' + trim(n / 1e7) + 'Cr';
  if (n >= 1e5) return '₹' + trim(n / 1e5) + 'L';
  if (n >= 1e3) return '₹' + trim(n / 1e3) + 'K';
  return '₹' + Math.round(n);
}

function dealUrl(portalId, dealId) {
  return `https://app.hubspot.com/contacts/${portalId}/deal/${dealId}`;
}

function parseJsonEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (e) {
    return fallback;
  }
}

// First association id from a v3 GET ...?associations=x response.
function firstAssociationId(obj, kind) {
  const list = obj && obj.associations && obj.associations[kind] && obj.associations[kind].results;
  if (!list || !list.length) return null;
  const primary = list.find((r) => /primary/i.test(r.type || ''));
  return String((primary || list[0]).id);
}

// HTTP nodes run with "continue on error"; treat error items as missing.
function okJson(json) {
  if (!json || json.error || json.status === 'error') return null;
  return json;
}

function hsAssoc(toId, typeId) {
  return { to: { id: String(toId) }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: Number(typeId) }] };
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Slack mrkdwn escaping for user-supplied text.
function slackEscape(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function noteRequest(dealId, html, assocTypeId, nowMs) {
  return {
    properties: { hs_timestamp: String(nowMs), hs_note_body: html },
    associations: [hsAssoc(dealId, assocTypeId)],
  };
}

// --- exports (stripped when inlined into n8n) ---
module.exports = {
  IST_OFFSET_MS, DAY_MS, istParts, istAt, notPast, istWeekday, istShortDate, istLongDate, istIsoDate,
  toNumber, parseTime, groupIndian, formatINR, formatINRShort, dealUrl, parseJsonEnv,
  firstAssociationId, okJson, hsAssoc, escapeHtml, slackEscape, noteRequest,
};
