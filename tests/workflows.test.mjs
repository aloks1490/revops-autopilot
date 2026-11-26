// Structural checks on the generated n8n exports, plus running the Code
// nodes with a stubbed n8n runtime ($env, $input, $json, $('Node')).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const load = (f) => JSON.parse(fs.readFileSync(new URL(`../workflows/${f}`, import.meta.url)));
const FILES = ['wf1_pipeline_hygiene.json', 'wf2_demo_done_followup.json', 'wf3_closed_won_handoff.json', 'wf_err_alerts.json'];

const ENV = {
  HUBSPOT_PORTAL_ID: '123', HUBSPOT_PIPELINE_ID: 'PIPELINE', STAGE_CLOSED_WON: 'closed_won', STAGE_CLOSED_LOST: 'closed_lost',
  STAGE_DEMO_DONE: 'demo_done', SLACK_SALES_CHANNEL: '#sales-ops', SLACK_DIGEST_CHANNEL: '#sales-ops',
  SLACK_NEW_CUSTOMER_CHANNEL: '#new-customer', SLACK_ALERTS_CHANNEL: '#automation-alerts',
  PROPOSAL_TEMPLATE_DOC_ID: 'tpl', INVOICES_SHEET_ID: 'sheet',
};

// Runs a Code node's jsCode the way n8n does (as an async function body).
async function runCode(node, ctx) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('$env', '$input', '$json', '$', node.parameters.jsCode);
  return fn(ctx.$env || ENV, ctx.$input, ctx.$json, ctx.$);
}

const nodeOf = (wf, name) => wf.nodes.find((n) => n.name === name);

test('exports are importable n8n workflows without credentials', () => {
  for (const f of FILES) {
    const wf = load(f);
    assert.ok(wf.name && Array.isArray(wf.nodes) && wf.connections, f);
    assert.equal(wf.settings.timezone, 'Asia/Kolkata');
    assert.equal(wf.settings.executionOrder, 'v1');
    assert.ok(!JSON.stringify(wf).includes('"credentials"'), `${f} contains credentials`);
    assert.equal(new Set(wf.nodes.map((n) => n.id)).size, wf.nodes.length, `${f} duplicate ids`);
  }
});

test('every Code node compiles', () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const f of FILES) {
    for (const n of load(f).nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
      assert.doesNotThrow(() => new AsyncFunction('$env', '$input', '$json', '$', n.parameters.jsCode), `${f} › ${n.name}`);
    }
  }
});

test('HubSpot and Stripe HTTP nodes retry 3× with 2s backoff', () => {
  for (const f of FILES) {
    for (const n of load(f).nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest')) {
      if (/api\.hubapi\.com|api\.stripe\.com/.test(n.parameters.url)) {
        assert.equal(n.retryOnFail, true, `${f} › ${n.name}`);
        assert.equal(n.maxTries, 3);
        assert.equal(n.waitBetweenTries, 2000);
      }
    }
  }
});

test('WF2/WF3 flag the deal on every successful path (idempotency)', () => {
  const wf2 = load('wf2_demo_done_followup.json');
  const flag2 = nodeOf(wf2, 'Flag deal (idempotency)');
  assert.equal(flag2.parameters.method, 'PATCH');
  for (const n of ['Prepare result (email)', 'Prepare result (no email)']) {
    assert.match(nodeOf(wf2, n).parameters.jsCode, /autopilot_followup_at/);
  }
  assert.match(nodeOf(wf2, 'Config').parameters.jsCode, /autopilot_followup_at', operator: 'NOT_HAS_PROPERTY'/);
  const wf3 = load('wf3_closed_won_handoff.json');
  assert.match(nodeOf(wf3, 'Prepare wrap-up').parameters.jsCode, /autopilot_handoff_at/);
  assert.match(nodeOf(wf3, 'Config').parameters.jsCode, /autopilot_handoff_at', operator: 'NOT_HAS_PROPERTY'/);
  // Blocked path must not set autopilot_handoff_at
  assert.doesNotMatch(JSON.stringify(nodeOf(wf3, 'Remember block reason')), /autopilot_handoff_at/);
});

test('WF1 Config + Classify run end to end on the seed fixture', async () => {
  const wf = load('wf1_pipeline_hygiene.json');
  const [cfgItem] = await runCode(nodeOf(wf, 'Config'), {});
  const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/seed_deals.json', import.meta.url)));
  cfgItem.json.nowMs = fx.generated_at_ms;
  const outputs = {
    Config: [cfgItem],
    'Get pipeline': [{ json: { stages: [{ id: 'demo_done', label: 'Demo done' }, { id: 'new_lead', label: 'New lead' }] } }],
  };
  const $ = (name) => ({ first: () => outputs[name][0], all: () => outputs[name] });
  const pages = [{ json: { results: fx.results.slice(0, 15) } }, { json: { results: fx.results.slice(15) } }];
  const [out] = await runCode(nodeOf(wf, 'Classify & rank'), { $input: { all: () => pages, first: () => pages[0] }, $ });
  assert.equal(out.json.flaggedCount, fx.expected_flagged_ids.length);
  assert.equal(out.json.channel, '#sales-ops');
  assert.match(JSON.stringify(out.json.slack.blocks), /Demo done/);
});

test('Config nodes fail loudly when env is missing', async () => {
  const wf = load('wf2_demo_done_followup.json');
  await assert.rejects(runCode(nodeOf(wf, 'Config'), { $env: {} }), /Missing n8n environment config: portalId/);
});

test('WF3 Build handoff runs with stubbed lookups (blocked deal)', async () => {
  const wf = load('wf3_closed_won_handoff.json');
  const [cfgItem] = await runCode(nodeOf(wf, 'Config'), {});
  const items = {
    Config: { json: cfgItem.json },
    'Get deal': { json: { id: '79', properties: { dealname: 'Orbit HR – Custom', amount: '900000', hubspot_owner_id: '1' } } },
    'Get contact': { json: { id: '9', properties: { email: 'x@orbit.example' } } },
    'Get company': { json: { id: '8', properties: { name: 'Orbit HR' } } },
    'Get owner': { json: { error: { message: '404' } } },
  };
  const $ = (name) => ({ first: () => items[name], item: items[name] });
  const out = await runCode(nodeOf(wf, 'Build handoff'), { $ });
  assert.equal(out.json.valid, false);
  assert.deepEqual(out.json.missing, ['plan_tier', 'billing_cycle']);
  assert.equal(out.json.shouldAlert, true);
});

test('WF-ERR formats an alert from an error-trigger payload', async () => {
  const wf = load('wf_err_alerts.json');
  const payload = { workflow: { name: 'WF2 — Demo done follow-up' }, execution: { id: '42', url: 'https://n8n/x/42', lastNodeExecuted: 'Get deal', error: { message: '429 Too Many Requests' } } };
  const [out] = await runCode(nodeOf(wf, 'Format alert'), { $input: { first: () => ({ json: payload }) } });
  assert.equal(out.json.slack.channel, '#automation-alerts');
  assert.match(out.json.slack.text, /WF2 — Demo done follow-up\* failed/);
  assert.match(out.json.slack.text, /Open execution/);
});
