// WF2 — "Demo done" follow-up: context building, proposal merge fields,
// recap email (RFC 2822 → base64url for the Gmail API).
// Depends on common.js.

function renderTemplate(tpl, vars) {
  return String(tpl).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

// Template file format: first line "Subject: ...", blank line, then body.
function splitEmailTemplate(tpl) {
  const lines = String(tpl).replace(/\r\n/g, '\n').split('\n');
  let subject = 'Following up on our demo';
  if (/^subject:/i.test(lines[0] || '')) {
    subject = lines.shift().replace(/^subject:\s*/i, '');
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  return { subject, body: lines.join('\n').trim() + '\n' };
}

// UTF-8 → base64 without Buffer/btoa (the Code-node sandbox may lack them).
function utf8Bytes(str) {
  const out = [];
  for (const ch of String(str)) {
    let c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

function base64(str) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const b = utf8Bytes(str);
  let s = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    s += A[(n >> 18) & 63] + A[(n >> 12) & 63] + (i + 1 < b.length ? A[(n >> 6) & 63] : '=') + (i + 2 < b.length ? A[n & 63] : '=');
  }
  return s;
}

function base64url(str) {
  return base64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function buildMimeMessage({ to, subject, body }) {
  const encSubject = /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${base64(subject)}?=`;
  const mime = [
    `To: ${to}`,
    `Subject: ${encSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64(body).replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n');
  return base64url(mime);
}

// Gathers deal/contact/company/owner into one flat object for the WF2 branch.
function buildFollowupContext({ cfg, deal, contact, company, owner, nowMs }) {
  const p = (deal && deal.properties) || {};
  const cp = (contact && contact.properties) || {};
  const co = (company && company.properties) || {};
  const dealId = String(deal.id);
  const companyName = co.name || p.dealname || 'your team';
  const amount = toNumber(p.amount);
  const planTier = p.plan_tier || 'Growth';
  const ownerName = owner ? [owner.firstName, owner.lastName].filter(Boolean).join(' ') || owner.email : 'The Bitscale team';
  const ownerId = p.hubspot_owner_id || (owner && String(owner.id)) || null;
  const due = istAt(nowMs, 3, 10, 0);
  const validUntil = istLongDate(nowMs + 14 * DAY_MS);
  const email = cp.email || null;
  const firstName = cp.firstname || 'there';

  const vars = {
    company: companyName,
    contact_first_name: firstName,
    plan_tier: planTier,
    seats: p.seats || '—',
    amount: amount === null ? 'To be confirmed' : formatINR(amount),
    valid_until: validUntil,
    owner_name: ownerName,
    deal_name: p.dealname || companyName,
    loom_url: cfg.loomUrl,
    case_study_url: (cfg.caseStudies[planTier] || cfg.caseStudies.default || {}).url || '',
    case_study_title: (cfg.caseStudies[planTier] || cfg.caseStudies.default || {}).title || 'Customer story',
  };

  const taskAssoc = [hsAssoc(dealId, cfg.assoc.taskToDeal)];
  if (contact && contact.id) taskAssoc.push(hsAssoc(contact.id, cfg.assoc.taskToContact));

  return {
    dealId,
    dealName: vars.deal_name,
    dealUrl: dealUrl(cfg.portalId, dealId),
    companyName,
    contactId: contact && contact.id ? String(contact.id) : null,
    contactEmail: email,
    hasEmail: Boolean(email),
    firstName,
    ownerId,
    ownerName,
    ownerSlack: (ownerId && cfg.ownerSlackMap[ownerId]) || cfg.salesChannel,
    autosend: cfg.autosend,
    vars,
    dueLabel: istWeekday(due),
    copyBody: Object.assign(
      { name: `${companyName} – Bitscale Proposal` },
      cfg.proposalsFolderId ? { parents: [cfg.proposalsFolderId] } : {},
    ),
    docRequests: ['company', 'contact_first_name', 'plan_tier', 'seats', 'amount', 'valid_until', 'owner_name'].map((k) => ({
      replaceAllText: { containsText: { text: `{{${k}}}`, matchCase: true }, replaceText: String(vars[k]) },
    })),
    followupTask: {
      properties: {
        hs_task_subject: `Follow up with ${firstName}: demo recap + proposal`,
        hs_task_body: `Demo recap and proposal for ${companyName} were prepared by Autopilot. Check the reply and move the deal forward.`,
        hs_timestamp: String(due.getTime()),
        hs_task_priority: 'HIGH',
        hs_task_status: 'NOT_STARTED',
        hs_task_type: 'EMAIL',
        ...(ownerId ? { hubspot_owner_id: String(ownerId) } : {}),
      },
      associations: taskAssoc,
    },
    missingContactTask: {
      properties: {
        hs_task_subject: `Add a contact to ${vars.deal_name}`,
        hs_task_body: 'The deal reached "Demo done" but has no contact with an email, so Autopilot could not draft the recap. Add a contact, then clear "autopilot_followup_at" on the deal to re-run.',
        hs_timestamp: String(notPast(istAt(nowMs, 0, 18, 0), nowMs).getTime()),
        hs_task_priority: 'HIGH',
        hs_task_status: 'NOT_STARTED',
        hs_task_type: 'TODO',
        ...(ownerId ? { hubspot_owner_id: String(ownerId) } : {}),
      },
      associations: [hsAssoc(dealId, cfg.assoc.taskToDeal)],
    },
  };
}

function buildRecapEmail(ctx, template, proposalUrl) {
  const { subject, body } = splitEmailTemplate(template);
  const vars = Object.assign({}, ctx.vars, { proposal_url: proposalUrl });
  const msg = { to: ctx.contactEmail, subject: renderTemplate(subject, vars), body: renderTemplate(body, vars) };
  return Object.assign(msg, { raw: buildMimeMessage(msg) });
}

// --- exports (stripped when inlined into n8n) ---
module.exports = { renderTemplate, splitEmailTemplate, base64, base64url, buildMimeMessage, buildFollowupContext, buildRecapEmail };
