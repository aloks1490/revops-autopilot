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

// Stage order from the pipeline definition: an array of HubSpot stages
// ({ id, label, displayOrder }) or a plain { id: label } map (key order).
function stageMeta(stages) {
  const labels = {};
  let order = [];
  if (Array.isArray(stages)) {
    const sorted = stages
      .map((s, i) => ({ s, i }))
      .sort((a, b) => (Number(a.s.displayOrder ?? a.i) - Number(b.s.displayOrder ?? b.i)) || a.i - b.i);
    for (const { s } of sorted) {
      labels[s.id] = s.label;
      order.push(String(s.id));
    }
  } else if (stages && typeof stages === 'object') {
    Object.assign(labels, stages);
    order = Object.keys(stages);
  }
  return { labels, order };
}

const NO_AMOUNT_KEY = '__no_amount__';

// Groups flagged deals into sections, closest to cash first:
// one section per open stage (latest stage first, highest amount first),
// then one "Needs an amount" section for deals that can't be valued.
function groupDeals(classified, stages, cfg) {
  const { labels, order } = stageMeta(stages);
  const closed = new Set(((cfg && cfg.closedStageIds) || []).map(String));
  const known = order.filter((id) => !closed.has(id)).reverse();
  const extra = [...new Set(classified.map((c) => String(c.stageId || '')))]
    .filter((id) => !known.includes(id) && !closed.has(id))
    .sort();
  const stageIds = [...known, ...extra];
  const rank = (id) => {
    const i = stageIds.indexOf(String(id || ''));
    return i === -1 ? stageIds.length : i;
  };
  const byName = (a, b) => a.name.localeCompare(b.name);

  const sections = [];
  for (const id of stageIds) {
    const deals = classified
      .filter((c) => c.amount !== null && String(c.stageId || '') === id)
      .sort((a, b) => b.amount - a.amount || b.issues.length - a.issues.length || byName(a, b));
    if (!deals.length) continue;
    sections.push({
      key: id,
      label: labels[id] || id || 'Unknown stage',
      deals,
      value: deals.reduce((s, c) => s + c.amount, 0),
    });
  }
  const noAmount = classified
    .filter((c) => c.amount === null)
    .sort((a, b) => rank(a.stageId) - rank(b.stageId) || byName(a, b));
  if (noAmount.length) {
    sections.push({ key: NO_AMOUNT_KEY, label: 'Needs an amount', deals: noAmount, value: 0 });
  }
  return sections;
}

// Flat list in digest order (every flagged deal, not just the ones shown).
function rankDeals(classified, stages, cfg) {
  return groupDeals(classified, stages, cfg).flatMap((s) => s.deals);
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
function buildDigest(deals, cfg, stages, nowMs) {
  const classified = classifyAll(deals, cfg, nowMs);
  const sections = groupDeals(classified, stages, cfg);
  const ranked = sections.flatMap((s) => s.deals);
  const { labels } = stageMeta(stages);
  const perSection = cfg.digestPerSection || 3;
  const totals = totalsFor(ranked);
  const openValue = ranked.reduce((s, c) => s + (c.amount || 0), 0);
  const title = `🧹 Pipeline hygiene — ${istShortDate(nowMs)}`;
  const summary =
    `*${ranked.length} deal${ranked.length === 1 ? '' : 's'} need${ranked.length === 1 ? 's' : ''} attention*` +
    (openValue > 0 ? ` (${formatINRShort(openValue)} in open value)` : '');

  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: title, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: summary } },
  ];
  for (const sec of sections) {
    const noAmount = sec.key === NO_AMOUNT_KEY;
    const n = sec.deals.length;
    const head = noAmount
      ? `*⚠ ${sec.label}* · ${n} deal${n === 1 ? '' : 's'}`
      : `*${slackEscape(sec.label)}* · ${n} flagged · ${formatINRShort(sec.value)}`;
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: head } });
    for (const c of sec.deals.slice(0, perSection)) {
      let detail;
      let issues = c.issues;
      if (noAmount) {
        detail = slackEscape(labels[c.stageId] || c.stageId || 'unknown stage');
        const others = issues.filter((i) => i !== 'missing_amount');
        if (others.length) issues = others;
      } else {
        detail = formatINRShort(c.amount);
      }
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${slackEscape(c.name)}* — ${detail}\n⚠ ${issueText({ ...c, issues }, cfg.staleDays)}`,
        },
        accessory: {
          type: 'button',
          text: { type: 'plain_text', text: 'Open in HubSpot' },
          url: dealUrl(cfg.portalId, c.id),
          action_id: `open_deal_${c.id}`,
        },
      });
    }
    const rest = n - Math.min(n, perSection);
    if (rest > 0) {
      const where = noAmount ? 'without an amount' : `in ${slackEscape(sec.label)}`;
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `+${rest} more ${where}` }] });
    }
  }
  const tl = totalsLine(totals);
  if (tl) {
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: tl }] });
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
    sections: sections.map((x) => ({ label: x.label, count: x.deals.length, value: x.value })),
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
module.exports = { buildHygieneSearch, classifyDeal, classifyAll, stageMeta, groupDeals, rankDeals, totalsFor, totalsLine, buildDigest, HYGIENE_PROPERTIES };
