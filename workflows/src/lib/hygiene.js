// WF1 — pipeline hygiene: search body, classification, ranking, Slack digest.
// Depends on common.js (inlined before this file).

const ISSUE_LABELS = {
  missing_amount: 'no amount',
  missing_close_date: 'no close date',
  overdue_close_date: 'close date passed',
  missing_next_step: 'no next step',
  stale: 'stale',
};

const TOTAL_LABELS = {
  missing_amount: ['missing amount', 'missing amount'],
  missing_close_date: ['missing close date', 'missing close dates'],
  overdue_close_date: ['overdue close date', 'overdue close dates'],
  missing_next_step: ['missing next step', 'missing next steps'],
  stale: ['stale', 'stale'],
};

const ISSUE_ORDER = ['missing_amount', 'missing_close_date', 'overdue_close_date', 'missing_next_step', 'stale'];

const HYGIENE_PROPERTIES = [
  'dealname', 'amount', 'closedate', 'hs_next_step', 'notes_last_updated',
  'last_touch_date', 'hubspot_owner_id', 'dealstage', 'pipeline',
];

// Five OR'ed filter groups (HubSpot's maximum). Each group:
// pipeline EQ id AND dealstage NOT_IN closed AND <one rule>.
function buildHygieneSearch(cfg, nowMs, after) {
  const base = [
    { propertyName: 'pipeline', operator: 'EQ', value: cfg.pipelineId },
    { propertyName: 'dealstage', operator: 'NOT_IN', values: cfg.closedStageIds },
  ];
  const staleCutoff = nowMs - cfg.staleDays * DAY_MS;
  const rules = [
    { propertyName: 'amount', operator: 'NOT_HAS_PROPERTY' },
    { propertyName: 'closedate', operator: 'NOT_HAS_PROPERTY' },
    { propertyName: 'closedate', operator: 'LT', value: String(nowMs) },
    { propertyName: 'hs_next_step', operator: 'NOT_HAS_PROPERTY' },
    { propertyName: cfg.staleProperty, operator: 'LT', value: String(staleCutoff) },
  ];
  const body = {
    filterGroups: rules.map((r) => ({ filters: [...base, r] })),
    properties: HYGIENE_PROPERTIES,
    limit: 100,
  };
  if (after) body.after = String(after);
  return body;
}

function classifyDeal(deal, cfg, nowMs) {
  const p = deal.properties || {};
  const issues = [];
  const amount = toNumber(p.amount);
  const close = parseTime(p.closedate);
  if (amount === null) issues.push('missing_amount');
  if (close === null) issues.push('missing_close_date');
  else if (close < nowMs) issues.push('overdue_close_date');
  if (!p.hs_next_step || !String(p.hs_next_step).trim()) issues.push('missing_next_step');
  const lastTouch = parseTime(p[cfg.staleProperty]);
  const daysSinceTouch = lastTouch === null ? null : Math.floor((nowMs - lastTouch) / DAY_MS);
  if (daysSinceTouch !== null && daysSinceTouch > cfg.staleDays) issues.push('stale');
  return {
    id: String(deal.id),
    name: p.dealname || `Deal ${deal.id}`,
    amount,
    stageId: p.dealstage,
    ownerId: p.hubspot_owner_id || null,
    daysSinceTouch,
    issues,
  };
}

// Dedupe deals matched by several filter groups, drop closed/other-pipeline
// deals defensively, and keep only deals with at least one issue.
function classifyAll(deals, cfg, nowMs) {
  const seen = new Map();
  for (const d of deals) {
    const p = d.properties || {};
    if (p.pipeline && cfg.pipelineId && p.pipeline !== cfg.pipelineId) continue;
    if (cfg.closedStageIds.includes(p.dealstage)) continue;
    if (!seen.has(String(d.id))) seen.set(String(d.id), d);
  }
  return [...seen.values()].map((d) => classifyDeal(d, cfg, nowMs)).filter((c) => c.issues.length > 0);
}

function rankDeals(classified) {
  return [...classified].sort((a, b) => {
    if (b.issues.length !== a.issues.length) return b.issues.length - a.issues.length;
    if (a.amount === null && b.amount === null) return a.name.localeCompare(b.name);
    if (a.amount === null) return 1;
    if (b.amount === null) return -1;
    return b.amount - a.amount;
  });
}

function issueText(c, staleDays) {
  return c.issues
    .map((i) => (i === 'stale' ? `${c.daysSinceTouch} days since last activity` : ISSUE_LABELS[i]))
    .join(' · ');
}

function totalsFor(classified) {
  const totals = {};
  for (const key of ISSUE_ORDER) totals[key] = 0;
  for (const c of classified) for (const i of c.issues) totals[i] += 1;
  return totals;
}

function totalsLine(totals) {
  const parts = ISSUE_ORDER.filter((k) => totals[k] > 0).map(
    (k) => `${totals[k]} ${TOTAL_LABELS[k][totals[k] === 1 ? 0 : 1]}`,
  );
  return parts.length ? `Totals: ${parts.join(' · ')}` : '';
}

// Builds everything WF1 needs downstream from raw search results.
function buildDigest(deals, cfg, stageLabels, nowMs) {
  const classified = classifyAll(deals, cfg, nowMs);
  const ranked = rankDeals(classified);
  const top = ranked.slice(0, cfg.topN);
  const rest = ranked.length - top.length;
  const totals = totalsFor(ranked);
  const openValue = ranked.reduce((s, c) => s + (c.amount || 0), 0);
  const title = `🧹 Pipeline hygiene — ${istShortDate(nowMs)}`;
  const summary =
    `*${ranked.length} deal${ranked.length === 1 ? '' : 's'} need${ranked.length === 1 ? 's' : ''} attention*` +
    (openValue > 0 ? ` (${formatINRShort(openValue)} in open value)` : '');

  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: title, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: summary } },
    { type: 'divider' },
  ];
  for (const c of top) {
    const value = c.amount === null ? 'amount missing' : formatINRShort(c.amount);
    const stage = stageLabels[c.stageId] || c.stageId || 'unknown stage';
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${slackEscape(c.name)}* — ${value} · ${slackEscape(stage)}\n⚠ ${issueText(c, cfg.staleDays)}`,
      },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: 'Open in HubSpot' },
        url: dealUrl(cfg.portalId, c.id),
        action_id: `open_deal_${c.id}`,
      },
    });
  }
  const footer = [];
  if (rest > 0) footer.push(`+${rest} more deal${rest === 1 ? '' : 's'} not shown`);
  const tl = totalsLine(totals);
  if (tl) footer.push(tl);
  if (footer.length) {
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: footer.join('\n') }] });
  }

  const updateInputs = ranked.map((c) => ({
    id: c.id,
    properties: { hygiene_flags: c.issues.map((i) => (i === 'stale' ? `stale_${cfg.staleDays}d` : i)).join(', ') },
  }));

  return {
    flaggedCount: ranked.length,
    openValue,
    totals,
    ranked,
    updateInputs: updateInputs.slice(0, 100),
    slack: {
      text: `${title}: ${ranked.length} deals need attention`,
      blocks,
    },
    cleanSlack: {
      text: `🧹 Pipeline hygiene — ${istShortDate(nowMs)}: Pipeline is clean ✅`,
    },
  };
}

// --- exports (stripped when inlined into n8n) ---
module.exports = { buildHygieneSearch, classifyDeal, classifyAll, rankDeals, totalsFor, totalsLine, buildDigest, HYGIENE_PROPERTIES };
