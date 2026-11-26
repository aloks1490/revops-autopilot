// Reads n8n environment variables into one config object.
// `assets` holds the repo templates that build.mjs inlines (case studies,
// plan checklists). Depends on common.js.

function buildConfig(env, assets) {
  const e = env || {};
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
  const closedStageIds = list(e.STAGE_CLOSED_IDS).length
    ? list(e.STAGE_CLOSED_IDS)
    : [e.STAGE_CLOSED_WON, e.STAGE_CLOSED_LOST].filter(Boolean);
  return {
    portalId: e.HUBSPOT_PORTAL_ID || '',
    pipelineId: e.HUBSPOT_PIPELINE_ID || '',
    stageDemoDone: e.STAGE_DEMO_DONE || '',
    stageClosedWon: e.STAGE_CLOSED_WON || '',
    closedStageIds,
    staleDays: Number(e.STALE_DAYS || 14),
    staleProperty: e.STALE_PROPERTY || 'last_touch_date',
    topN: Number(e.DIGEST_TOP_N || 10),
    digestChannel: e.SLACK_DIGEST_CHANNEL || e.SLACK_SALES_CHANNEL || '',
    salesChannel: e.SLACK_SALES_CHANNEL || '',
    newCustomerChannel: e.SLACK_NEW_CUSTOMER_CHANNEL || '',
    alertsChannel: e.SLACK_ALERTS_CHANNEL || '',
    ownerSlackMap: parseJsonEnv(e.OWNER_SLACK_MAP, {}),
    csOwnerId: e.CS_OWNER_ID || '',
    autosend: bool(e.AUTOSEND, false),
    invoiceMode: String(e.INVOICE_MODE || 'sheets').toLowerCase() === 'stripe' ? 'stripe' : 'sheets',
    invoicesSheetId: e.INVOICES_SHEET_ID || '',
    invoicesSheetGid: e.INVOICES_SHEET_GID || '0',
    invoicesSheetTab: e.INVOICES_SHEET_TAB || 'Invoices',
    proposalTemplateId: e.PROPOSAL_TEMPLATE_DOC_ID || '',
    proposalsFolderId: e.PROPOSALS_FOLDER_ID || '',
    loomUrl: e.LOOM_WALKTHROUGH_URL || '',
    caseStudies: parseJsonEnv(e.CASE_STUDIES_JSON, (assets && assets.caseStudies) || {}),
    planConfig: (assets && assets.planConfig) || {},
    assoc: {
      taskToDeal: Number(e.ASSOC_TASK_TO_DEAL || 216),
      taskToContact: Number(e.ASSOC_TASK_TO_CONTACT || 204),
      taskToCompany: Number(e.ASSOC_TASK_TO_COMPANY || 192),
      noteToDeal: Number(e.ASSOC_NOTE_TO_DEAL || 214),
    },
  };
}

function requireConfig(cfg, keys) {
  const missing = keys.filter((k) => !cfg[k] || (Array.isArray(cfg[k]) && !cfg[k].length));
  if (missing.length) {
    throw new Error(`Missing n8n environment config: ${missing.join(', ')}. See .env.example.`);
  }
  return cfg;
}

// --- exports (stripped when inlined into n8n) ---
module.exports = { buildConfig, requireConfig };
