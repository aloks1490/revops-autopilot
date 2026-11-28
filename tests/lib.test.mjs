// Unit tests for the logic inlined into the n8n Code nodes.
//   node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadLibs } from '../workflows/src/inline.mjs';

const C = loadLibs(['common'], ['groupIndian', 'formatINR', 'formatINRShort', 'istAt', 'istWeekday', 'istShortDate', 'istIsoDate', 'firstAssociationId', 'okJson']);
const H = loadLibs(['hygiene'], ['buildHygieneSearch', 'classifyDeal', 'buildDigest', 'rankDeals', 'groupDeals']);
const F = loadLibs(['followup'], ['renderTemplate', 'splitEmailTemplate', 'buildMimeMessage', 'buildFollowupContext', 'buildRecapEmail']);
const X = loadLibs(['handoff'], ['validateHandoff', 'computeInvoice', 'nextInvoiceNo', 'buildHandoff', 'newCustomerSlack']);
const CFG = loadLibs(['config'], ['buildConfig']);

const ASSETS = {
  caseStudies: JSON.parse(fs.readFileSync(new URL('../templates/case_studies.json', import.meta.url))),
  planConfig: JSON.parse(fs.readFileSync(new URL('../templates/plan_checklists.json', import.meta.url))),
};
const ENV = {
  HUBSPOT_PORTAL_ID: '123', HUBSPOT_PIPELINE_ID: 'PIPELINE', STAGE_CLOSED_WON: 'closed_won', STAGE_CLOSED_LOST: 'closed_lost',
  STAGE_DEMO_DONE: 'demo_done', SLACK_SALES_CHANNEL: '#sales-ops', SLACK_NEW_CUSTOMER_CHANNEL: '#new-customer',
  OWNER_SLACK_MAP: '{"1":"U123"}', CS_OWNER_ID: '99',
};
const cfg = CFG.buildConfig(ENV, ASSETS);
// Wed 26 Nov 2026, 09:00 IST
const NOW = Date.UTC(2026, 10, 26, 3, 30);
// Pipeline stages as HubSpot returns them (deliberately out of displayOrder).
const STAGES = [
  { id: 'demo_done', label: 'Demo done', displayOrder: 2 },
  { id: 'new_lead', label: 'New lead', displayOrder: 0 },
  { id: 'discovery', label: 'Discovery call', displayOrder: 1 },
  { id: 'proposal_sent', label: 'Proposal sent', displayOrder: 3 },
  { id: 'negotiation', label: 'Negotiation', displayOrder: 4 },
  { id: 'closed_won', label: 'Closed won', displayOrder: 5 },
  { id: 'closed_lost', label: 'Closed lost', displayOrder: 6 },
];

test('Indian currency formatting', () => {
  assert.equal(C.groupIndian(360000), '3,60,000');
  assert.equal(C.groupIndian(12345678), '1,23,45,678');
  assert.equal(C.groupIndian(999), '999');
  assert.equal(C.formatINR(360000), '₹3,60,000');
  assert.equal(C.formatINRShort(120000), '₹1.2L');
  assert.equal(C.formatINRShort(420000), '₹4.2L');
  assert.equal(C.formatINRShort(85000), '₹85K');
  assert.equal(C.formatINRShort(15000000), '₹1.5Cr');
});

test('IST date helpers', () => {
  assert.equal(C.istShortDate(NOW), 'Thu 26 Nov');
  // 23:30 UTC on 25 Nov is already 26 Nov in IST
  assert.equal(C.istIsoDate(Date.UTC(2026, 10, 25, 23, 30)), '2026-11-26');
  const due = C.istAt(NOW, 3, 10, 0);
  assert.equal(due.toISOString(), '2026-11-29T04:30:00.000Z');
  assert.equal(C.istWeekday(due), 'Sun');
});

test('association + error-item helpers', () => {
  const deal = { associations: { companies: { results: [{ id: '7', type: 'deal_to_company_unlabeled' }, { id: '7', type: 'deal_to_company' }] } } };
  assert.equal(C.firstAssociationId(deal, 'companies'), '7');
  assert.equal(C.firstAssociationId(deal, 'contacts'), null);
  assert.equal(C.okJson({ error: { message: 'Not found' } }), null);
  assert.deepEqual(C.okJson({ id: '1' }), { id: '1' });
});

test('hygiene search uses 5 groups and stays under HubSpot filter limits', () => {
  const body = H.buildHygieneSearch(cfg, NOW);
  assert.equal(body.filterGroups.length, 5);
  const total = body.filterGroups.reduce((s, g) => s + g.filters.length, 0);
  assert.ok(total <= 18, `total filters ${total}`);
  assert.ok(body.filterGroups.every((g) => g.filters.length <= 6));
  assert.deepEqual(body.filterGroups[0].filters[1].values, ['closed_won', 'closed_lost']);
  assert.equal(H.buildHygieneSearch(cfg, NOW, 'abc').after, 'abc');
});

test('WF1 flags every messy seeded deal and none of the clean ones', () => {
  const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/seed_deals.json', import.meta.url)));
  // Search may return the same deal from several filter groups: duplicate it.
  const results = [...fx.results, ...fx.results.slice(7, 12)];
  const digest = H.buildDigest(results, cfg, STAGES, fx.generated_at_ms);
  const flagged = digest.ranked.map((d) => d.id).sort();
  assert.deepEqual(flagged, [...fx.expected_flagged_ids].sort());
  assert.deepEqual(digest.totals, fx.expected_counts);
  assert.equal(digest.updateInputs.length, flagged.length);
  // Sections run closest-to-cash first, "Needs an amount" last, empty stages hidden.
  const order = ['Negotiation', 'Proposal sent', 'Demo done', 'Discovery call', 'New lead', 'Needs an amount'];
  const labels = digest.sections.map((x) => x.label);
  assert.deepEqual(labels, order.filter((l) => labels.includes(l)));
  assert.equal(labels.at(-1), 'Needs an amount');
  // At most 3 deals per section, "+N more" where cut, under Slack's 50-block limit.
  const dealBlocks = digest.slack.blocks.filter((b) => b.accessory);
  assert.equal(dealBlocks.length, digest.sections.reduce((s, x) => s + Math.min(3, x.count), 0));
  assert.ok(digest.slack.blocks.length <= 50, `blocks ${digest.slack.blocks.length}`);
  const cut = digest.sections.filter((x) => x.count > 3).length;
  assert.equal(JSON.stringify(digest.slack.blocks).match(/\+\d+ more (in|without)/g)?.length || 0, cut);
});

test('grouping: latest stage first, amount desc within stage, no-amount section last', () => {
  const mk = (id, stageId, amount, issues = ['stale']) => ({ id, name: id, stageId, amount, issues });
  const deals = [
    mk('lead-big', 'new_lead', 900000),
    mk('neg-small', 'negotiation', 100000),
    mk('neg-big', 'negotiation', 1700000),
    mk('neg-tie-2', 'negotiation', 100000, ['stale', 'missing_next_step']),
    mk('demo', 'demo_done', 1000000),
    mk('noamt-lead', 'new_lead', null, ['missing_amount']),
    mk('noamt-neg', 'negotiation', null, ['missing_amount']),
    mk('odd', 'some_new_stage', 50000),
  ];
  const sections = H.groupDeals(deals, STAGES, cfg);
  assert.deepEqual(sections.map((x) => x.label), ['Negotiation', 'Demo done', 'New lead', 'some_new_stage', 'Needs an amount']);
  assert.deepEqual(sections[0].deals.map((d) => d.id), ['neg-big', 'neg-tie-2', 'neg-small']);
  assert.equal(sections[0].value, 1900000);
  assert.deepEqual(sections.at(-1).deals.map((d) => d.id), ['noamt-neg', 'noamt-lead']);
  assert.deepEqual(H.rankDeals(deals, STAGES, cfg).map((d) => d.id),
    ['neg-big', 'neg-tie-2', 'neg-small', 'demo', 'lead-big', 'odd', 'noamt-neg', 'noamt-lead']);
});

test('digest lines: value in stage sections, stage name in the no-amount section', () => {
  const deal = (id, stage, amount, extra = {}) => ({ id, properties: { dealname: id, dealstage: stage, pipeline: 'PIPELINE', amount, closedate: '2027-01-01', hs_next_step: 'x', last_touch_date: '2026-09-01', ...extra } });
  const many = [1, 2, 3, 4, 5].map((i) => deal(`Neg ${i}`, 'negotiation', String(i * 100000)));
  const digest = H.buildDigest([...many, deal('Mystery', 'negotiation', '')], cfg, STAGES, NOW);
  const text = JSON.stringify(digest.slack.blocks);
  assert.match(text, /\*Negotiation\* · 5 flagged · ₹15L/);
  assert.match(text, /\*Neg 5\* — ₹5L/);
  assert.doesNotMatch(text, /\*Neg 2\*/);
  assert.match(text, /\+2 more in Negotiation/);
  assert.match(text, /\*⚠ Needs an amount\* · 1 deal/);
  assert.match(text, /\*Mystery\* — Negotiation\\n⚠ \d+ days since last activity/);
});

test('clean pipeline produces the clean message', () => {
  const digest = H.buildDigest([], cfg, {}, NOW);
  assert.equal(digest.flaggedCount, 0);
  assert.match(digest.cleanSlack.text, /Pipeline is clean ✅/);
});

test('recap email renders every merge field and encodes as base64url MIME', () => {
  const tpl = fs.readFileSync(new URL('../templates/email_demo_recap.md', import.meta.url), 'utf8');
  const ctx = F.buildFollowupContext({
    cfg,
    deal: { id: '55', properties: { dealname: 'Acme – Growth', amount: '360000', plan_tier: 'Growth', seats: '15', hubspot_owner_id: '1' } },
    contact: { id: '9', properties: { email: 'priya@acme.example', firstname: 'Priya' } },
    company: { id: '7', properties: { name: 'Acme Analytics' } },
    owner: { id: '1', firstName: 'Alok', lastName: 'S' },
    nowMs: NOW,
  });
  assert.equal(ctx.ownerSlack, 'U123');
  assert.equal(ctx.hasEmail, true);
  assert.equal(ctx.dueLabel, 'Sun');
  assert.equal(ctx.followupTask.associations.length, 2);
  const email = F.buildRecapEmail(ctx, tpl, 'https://docs.google.com/document/d/abc/edit');
  assert.doesNotMatch(email.subject + email.body, /\{\{/);
  assert.match(email.body, /Hi Priya/);
  assert.match(email.body, /₹3,60,000/);
  assert.match(email.body, /Pazcare scaled contact enrichment 3-4x: https:\/\/bitscale\.ai\/case-studies\//);
  const mime = Buffer.from(email.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.match(mime, /^To: priya@acme\.example\r\n/);
  const [, bodyB64] = mime.split('\r\n\r\n');
  assert.equal(Buffer.from(bodyB64.replace(/\r\n/g, ''), 'base64').toString('utf8'), email.body);
  // Non-ASCII subject is RFC 2047 encoded
  assert.match(mime, /Subject: =\?UTF-8\?B\?/);
});

test('follow-up context without a contact goes down the no-email branch', () => {
  const ctx = F.buildFollowupContext({ cfg, deal: { id: '56', properties: { dealname: 'Quillstack – Starter' } }, contact: null, company: null, owner: null, nowMs: NOW });
  assert.equal(ctx.hasEmail, false);
  assert.equal(ctx.ownerSlack, '#sales-ops');
  assert.match(ctx.missingContactTask.properties.hs_task_subject, /Add a contact to Quillstack/);
});

test('validation gate lists missing fields', () => {
  assert.deepEqual(X.validateHandoff({ properties: { amount: '900000', seats: '25' } }, { properties: { email: 'a@b.example' } }), ['plan_tier', 'billing_cycle']);
  assert.deepEqual(X.validateHandoff({ properties: { plan_tier: 'Growth', amount: '1', billing_cycle: 'Annual' } }, null), ['contact email']);
});

test('invoice maths and numbering', () => {
  assert.deepEqual(X.computeInvoice(360000, '15', NOW), { subtotal: 360000, gst: 64800, total: 424800, seats: 15, dueDate: '2026-12-11' });
  assert.equal(X.nextInvoiceNo(undefined, NOW), 'BS-2026-0001');
  assert.equal(X.nextInvoiceNo([['BS-2026-0006'], ['BS-2026-0002'], ['BS-2025-0099'], ['junk']], NOW), 'BS-2026-0007');
});

test('handoff: complete Growth deal', () => {
  const h = X.buildHandoff({
    cfg,
    deal: { id: '77', properties: { dealname: 'Lumen – Growth', plan_tier: 'Growth', billing_cycle: 'Annual', seats: '15', amount: '360000', hubspot_owner_id: '1', createdate: '2026-11-03T00:00:00Z', closedate: '2026-11-26T00:00:00Z' } },
    contact: { id: '9', properties: { email: 'x@lumen.example' } },
    company: { id: '8', properties: { name: 'Lumen Ledger' } },
    owner: { id: '1', firstName: 'Alok' },
    nowMs: NOW,
  });
  assert.equal(h.valid, true);
  assert.equal(h.taskInputs.length, 4);
  assert.equal(h.closedInDays, 23);
  assert.equal(h.callDueLabel, 'Tue'); // 4th item, D+5 from Thu 26 Nov
  assert.equal(h.taskInputs[0].properties.hubspot_owner_id, '1');
  assert.equal(h.taskInputs[0].associations.length, 2);
  assert.equal(h.stripe.amountPaise, 36000000);
  const s = X.newCustomerSlack(h, { invoiceNo: 'BS-2026-0007', invoiceUrl: 'https://x', mode: 'sheets' }, '#new-customer');
  assert.match(JSON.stringify(s), /Growth · Annual · 15 seats · ₹3,60,000/);
  assert.match(JSON.stringify(s), /Closed in 23 days/);
});

test('tasks are never created already overdue', () => {
  const evening = Date.UTC(2026, 10, 27, 12, 0); // 17:30 IST, after the 10:00 D+0 slot
  const h = X.buildHandoff({
    cfg, nowMs: evening, company: null, owner: null,
    deal: { id: '80', properties: { plan_tier: 'Starter', billing_cycle: 'Monthly', amount: '90000', hubspot_owner_id: '1' } },
    contact: { id: '9', properties: { email: 'x@y.example.com' } },
  });
  assert.equal(Number(h.taskInputs[0].properties.hs_timestamp), evening + 3600000);
  assert.ok(Number(h.taskInputs[1].properties.hs_timestamp) > evening);
  const late = Date.UTC(2026, 10, 27, 14, 0); // 19:30 IST, after 18:00
  const ctx = F.buildFollowupContext({ cfg, deal: { id: '56', properties: {} }, contact: null, company: null, owner: null, nowMs: late });
  assert.equal(Number(ctx.missingContactTask.properties.hs_timestamp), late + 3600000);
});

test('handoff: Enterprise tasks go to the CS owner', () => {
  const h = X.buildHandoff({
    cfg,
    deal: { id: '78', properties: { plan_tier: 'Enterprise', billing_cycle: 'Annual', amount: '1200000', hubspot_owner_id: '1' } },
    contact: { id: '9', properties: { email: 'x@y.example' } }, company: null, owner: null, nowMs: NOW,
  });
  assert.equal(h.taskInputs.length, 6);
  assert.ok(h.taskInputs.every((t) => t.properties.hubspot_owner_id === '99'));
});

test('handoff: blocked deal alerts once per set of missing fields', () => {
  const args = (blocked) => ({
    cfg, nowMs: NOW, company: { id: '8', properties: { name: 'Orbit HR' } }, owner: null,
    contact: { id: '9', properties: { email: 'x@orbit.example' } },
    deal: { id: '79', properties: { amount: '900000', hubspot_owner_id: '1', autopilot_handoff_blocked: blocked } },
  });
  const first = X.buildHandoff(args(''));
  assert.equal(first.valid, false);
  assert.equal(first.shouldAlert, true);
  assert.match(first.blockedSlack.text, /Orbit HR marked won but missing plan_tier, billing_cycle/);
  assert.equal(X.buildHandoff(args('plan_tier, billing_cycle')).shouldAlert, false);
  assert.equal(X.buildHandoff(args('plan_tier')).shouldAlert, true);
});
