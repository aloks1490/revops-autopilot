// WF3 — closed-won handoff: validation gate, onboarding checklist,
// invoice maths (GST 18%), invoice numbering, Slack announcement.
// Depends on common.js.

const VALID_TIERS = ['Starter', 'Growth', 'Enterprise'];
const CHECKLIST_DAY_OFFSETS = [0, 1, 3, 5, 7, 10];
const GST_RATE = 0.18;

function validateHandoff(deal, contact) {
  const p = (deal && deal.properties) || {};
  const missing = [];
  if (!VALID_TIERS.includes(p.plan_tier)) missing.push('plan_tier');
  const amount = toNumber(p.amount);
  if (amount === null || amount <= 0) missing.push('amount');
  if (!p.billing_cycle) missing.push('billing_cycle');
  const email = contact && contact.properties && contact.properties.email;
  if (!email) missing.push('contact email');
  return missing;
}

function computeInvoice(amount, seats, nowMs) {
  const subtotal = Math.round(amount);
  const gst = Math.round(subtotal * GST_RATE);
  return {
    subtotal,
    gst,
    total: subtotal + gst,
    seats: toNumber(seats) || 1,
    dueDate: istIsoDate(nowMs + 15 * DAY_MS),
  };
}

// Column A of the Invoices sheet → next "BS-<year>-NNNN".
function nextInvoiceNo(columnValues, nowMs) {
  const year = istParts(nowMs).y;
  const re = new RegExp(`^BS-${year}-(\\d{4,})$`);
  let max = 0;
  for (const row of columnValues || []) {
    const v = Array.isArray(row) ? row[0] : row;
    const m = re.exec(String(v || '').trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `BS-${year}-${String(max + 1).padStart(4, '0')}`;
}

function buildChecklistTasks({ planConfig, planTier, dealId, companyId, companyName, ownerId, csOwnerId, assoc, nowMs }) {
  const plan = planConfig[planTier];
  const assignee = planTier === 'Enterprise' && csOwnerId ? csOwnerId : ownerId;
  return plan.checklist.map((item, i) => {
    const offset = CHECKLIST_DAY_OFFSETS[Math.min(i, CHECKLIST_DAY_OFFSETS.length - 1)];
    const due = notPast(istAt(nowMs, offset, 10, 0), nowMs);
    const associations = [hsAssoc(dealId, assoc.taskToDeal)];
    if (companyId) associations.push(hsAssoc(companyId, assoc.taskToCompany));
    return {
      item,
      due,
      input: {
        properties: {
          hs_task_subject: `[Onboarding] ${item} — ${companyName}`,
          hs_task_body: `Onboarding checklist step ${i + 1}/${plan.checklist.length} for ${companyName} (${planTier}). Created by Autopilot on closed-won.`,
          hs_timestamp: String(due.getTime()),
          hs_task_priority: i === 0 ? 'HIGH' : 'MEDIUM',
          hs_task_status: 'NOT_STARTED',
          hs_task_type: /call/i.test(item) ? 'CALL' : 'TODO',
          ...(assignee ? { hubspot_owner_id: String(assignee) } : {}),
        },
        associations,
      },
    };
  });
}

// Everything WF3 needs after the deal/contact/company/owner fetches.
function buildHandoff({ cfg, deal, contact, company, owner, nowMs }) {
  const p = (deal && deal.properties) || {};
  const dealId = String(deal.id);
  const companyId = company && company.id ? String(company.id) : null;
  const companyName = (company && company.properties && company.properties.name) || p.dealname || `Deal ${dealId}`;
  const ownerId = p.hubspot_owner_id || null;
  const ownerFirst = (owner && (owner.firstName || owner.email)) || 'Unassigned';
  const missing = validateHandoff(deal, contact);
  const blockKey = missing.join(', ');
  const base = {
    dealId,
    dealName: p.dealname || companyName,
    dealUrl: dealUrl(cfg.portalId, dealId),
    companyId,
    companyName,
    ownerId,
    ownerName: ownerFirst,
    ownerSlack: (ownerId && cfg.ownerSlackMap[ownerId]) || cfg.salesChannel,
    contactEmail: (contact && contact.properties && contact.properties.email) || null,
    contactName: (contact && contact.properties && [contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(' ')) || null,
    missing,
    valid: missing.length === 0,
  };

  if (!base.valid) {
    const previous = p.autopilot_handoff_blocked || '';
    return Object.assign(base, {
      blockKey,
      // Only alert when the set of missing fields changes; otherwise every
      // 5-minute poll would create another task and Slack post.
      shouldAlert: previous !== blockKey,
      blockedSlack: {
        channel: base.ownerSlack,
        text: `⛔ ${companyName} marked won but missing ${blockKey}, so the handoff is paused. Fill them in on the deal and it will go through on the next poll.`,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `⛔ *${slackEscape(companyName)}* marked won but missing *${slackEscape(blockKey)}*, so the handoff is paused.\nFill them in and it goes through on the next poll.` },
            accessory: { type: 'button', text: { type: 'plain_text', text: 'Open in HubSpot' }, url: base.dealUrl, action_id: `open_deal_${dealId}` } },
        ],
      },
      blockedTask: {
        properties: {
          hs_task_subject: `Complete handoff fields for ${base.dealName}: ${blockKey}`,
          hs_task_body: `The deal is Closed won but the onboarding handoff is paused until these are filled in: ${blockKey}.`,
          hs_timestamp: String(notPast(istAt(nowMs, 0, 18, 0), nowMs).getTime()),
          hs_task_priority: 'HIGH',
          hs_task_status: 'NOT_STARTED',
          hs_task_type: 'TODO',
          ...(ownerId ? { hubspot_owner_id: String(ownerId) } : {}),
        },
        associations: [hsAssoc(dealId, cfg.assoc.taskToDeal)],
      },
      blockedUpdate: { properties: { autopilot_handoff_blocked: blockKey } },
    });
  }

  const planTier = p.plan_tier;
  const amount = toNumber(p.amount);
  const invoice = computeInvoice(amount, p.seats, nowMs);
  const tasks = buildChecklistTasks({
    planConfig: cfg.planConfig, planTier, dealId, companyId, companyName,
    ownerId, csOwnerId: cfg.csOwnerId, assoc: cfg.assoc, nowMs,
  });
  const callTask = tasks.find((t) => /call/i.test(t.item));
  const created = parseTime(p.createdate);
  const closed = parseTime(p.closedate) || nowMs;
  const closedInDays = created === null ? null : Math.max(0, Math.round((closed - created) / DAY_MS));

  return Object.assign(base, {
    planTier,
    billingCycle: p.billing_cycle,
    seats: invoice.seats,
    amount,
    invoice,
    taskInputs: tasks.map((t) => t.input),
    taskCount: tasks.length,
    callDueLabel: callTask ? istWeekday(callTask.due) : null,
    closedInDays,
    onboardingCall: Boolean(cfg.planConfig[planTier].onboarding_call),
    stripe: {
      description: `Bitscale ${planTier} plan · ${p.billing_cycle} · ${invoice.seats} seats`,
      amountPaise: invoice.subtotal * 100,
      gstPaise: invoice.gst * 100,
    },
  });
}

function sheetsInvoiceRow(h, invoiceNo) {
  return [
    invoiceNo, h.companyName, h.planTier, h.billingCycle, h.seats,
    h.invoice.subtotal, h.invoice.gst, h.invoice.total, h.invoice.dueDate, 'Draft', h.dealId,
  ];
}

function newCustomerSlack(h, inv, channel) {
  const onboarding = `${h.taskCount} tasks created` + (h.callDueLabel ? `, kickoff call due ${h.callDueLabel}` : '');
  const lines = [
    `*Plan:* ${h.planTier} · ${h.billingCycle} · ${h.seats} seats · ${formatINR(h.amount)}`,
    `*Owner:* ${slackEscape(h.ownerName)}` + (h.closedInDays === null ? '' : `  ·  Closed in ${h.closedInDays} day${h.closedInDays === 1 ? '' : 's'}`),
    `*Onboarding:* ${onboarding}`,
    `*Invoice:* ${inv.invoiceNo} (draft) · total ${formatINR(h.invoice.total)} incl. GST`,
  ];
  return {
    channel,
    text: `🎉 New customer: ${h.companyName}`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `🎉 New customer: ${h.companyName}`, emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
      {
        type: 'actions',
        elements: [
          ...(inv.invoiceUrl ? [{ type: 'button', text: { type: 'plain_text', text: 'View invoice' }, url: inv.invoiceUrl, action_id: 'view_invoice' }] : []),
          { type: 'button', text: { type: 'plain_text', text: 'Open in HubSpot' }, url: h.dealUrl, action_id: 'open_deal' },
        ],
      },
    ],
  };
}

function handoffNoteHtml(h, inv) {
  return [
    '<p><strong>Autopilot: closed-won handoff complete</strong></p>',
    `<p>Plan: ${escapeHtml(h.planTier)} · ${escapeHtml(h.billingCycle)} · ${h.seats} seats · ${formatINR(h.amount)}</p>`,
    `<p>Onboarding: ${h.taskCount} checklist tasks created.</p>`,
    `<p>Invoice: ${escapeHtml(inv.invoiceNo)} (draft, ${escapeHtml(inv.mode)}) — total ${formatINR(h.invoice.total)} incl. 18% GST, due ${h.invoice.dueDate}.</p>`,
    h.companyId ? '<p>Company lifecycle stage set to Customer.</p>' : '',
  ].join('');
}

// --- exports (stripped when inlined into n8n) ---
module.exports = { validateHandoff, computeInvoice, nextInvoiceNo, buildChecklistTasks, buildHandoff, sheetsInvoiceRow, newCustomerSlack, handoffNoteHtml };
