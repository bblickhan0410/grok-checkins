// Grok appointment-outcome check-ins for Matt Smith Real Estate Group.
//
// Watcher (cron, every 15 min): finds SISU clients whose appointment was SET but not yet MET,
//   creates a check-in for the assigned agent, and texts them that evening, then every evening
//   until they reply (or the appointment gets marked met / archived in SISU some other way).
// Reply handler (/twilio/inbound): Grok reads the agent's reply -> SISU "1st Time Appt Met" /
//   "Signed Date" updated -> confirmation text back.
// Admin endpoints (Bearer ADMIN_TOKEN) for testing and reports.
//
// Safety switches (wrangler.jsonc vars):
//   WATCHER_MODE       off | dry (report only) | live (create check-ins + send texts)
//   ALLOWED_CLIENT_IDS comma list, or "*" for everyone. Anything else = test mode:
//                      only listed clients are touched, and texts go ONLY to the TEST_PHONE secret.

import { SYSTEM_PROMPT } from "./prompt.js";

const SISU_BASE = "https://api.sisu.co/api";
const XAI_URL = "https://api.x.ai/v1/chat/completions";
const LOG_TTL_SECONDS = 90 * 24 * 3600;
const ASKED_TTL_SECONDS = 60 * 24 * 3600;
const HOUR_MS = 3600 * 1000;
// Twilio's Messaging Service handles these keywords itself (opt-out / opt-in / help).
const RESERVED_KEYWORDS = new Set([
  "stop", "stopall", "unsubscribe", "cancel", "end", "quit",
  "start", "unstop", "join", "help", "info", "support",
]);
const enc = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/health") return health(request, env, url);
      if (request.method === "POST" && url.pathname === "/twilio/inbound") return twilioInbound(request, env);
      if (url.pathname.startsWith("/admin/")) {
        if (!(await adminOk(request, env))) return json({ error: "unauthorized" }, 401);
        if (request.method === "POST" && url.pathname === "/admin/start") return adminStart(request, env);
        if (request.method === "POST" && url.pathname === "/admin/simulate") return adminSimulate(request, env);
        if (request.method === "POST" && url.pathname === "/admin/clear") return adminClear(request, env);
        if (request.method === "POST" && url.pathname === "/admin/run-schedule") return adminRunSchedule(request, env);
        if (request.method === "GET" && url.pathname === "/admin/pending") return adminPending(env);
        if (request.method === "GET" && url.pathname === "/admin/log") return adminLog(env);
        if (request.method === "GET" && url.pathname === "/admin/scan-report") return adminScanReport(env);
        if (request.method === "POST" && url.pathname === "/admin/agent-phones") return adminPutPhones(request, env);
        if (request.method === "GET" && url.pathname === "/admin/agent-phones") return adminPhonesSummary(env);
        if (request.method === "POST" && url.pathname === "/admin/sync-roster") return json(await syncRoster(env).catch((e) => ({ error: String(e) })));
        if (request.method === "GET" && url.pathname === "/admin/roster-report") return json(JSON.parse((await env.STATE.get("report:roster_sync")) || "{}"));
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("unhandled", err && err.stack ? err.stack : String(err));
      return new Response("Internal error", { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSchedule(env, {}).catch((err) => console.error("schedule failed", err && err.stack ? err.stack : String(err))));
  },
};

// ================================================================ Schedule: watcher + reminders

async function runSchedule(env, { forceScan = false, ignoreHours = false } = {}) {
  const mode = String(env.WATCHER_MODE || "off");
  const summary = { mode, test_mode: isTestMode(env) };
  if (mode === "off") return { ...summary, skipped: "WATCHER_MODE is off" };

  const now = new Date();
  const local = localParts(env, now);
  const scanStart = Number(env.SCAN_START_HOUR || 8);
  const evening = Number(env.EVENING_HOUR || 18);
  const endHour = Number(env.SEND_END_HOUR || 20);
  summary.local_time = `${local.date} ${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
  const scanHours = local.hour >= scanStart && local.hour < endHour;
  const sendHours = local.hour >= evening && local.hour < endHour;
  if (!scanHours && !ignoreHours) return { ...summary, skipped: `outside hours (${scanStart}:00-${endHour}:00)` };

  // Scan SISU (and re-read the Texting Roster sheet) at most once an hour.
  const lastScan = Number((await env.STATE.get("meta:last_scan")) || 0);
  if (forceScan || now.getTime() - lastScan > 55 * 60 * 1000) {
    try { summary.roster = await syncRoster(env); } catch (err) { summary.roster = { error: String(err) }; console.error("roster sync failed", String(err)); }
    summary.scan = await scanSisu(env, mode, local);
    await env.STATE.put("meta:last_scan", String(now.getTime()));
  }
  if (mode === "live" && (sendHours || ignoreHours)) summary.reminders = await sendDueReminders(env, now, local);
  return summary;
}

async function scanSisu(env, mode, local) {
  const afterDays = Number(env.CHECKIN_AFTER_DAYS || 2);
  const maxAgeDays = Number(env.CHECKIN_MAX_AGE_DAYS || 14);
  const start = addDays(local.date, -maxAgeDays);
  const end = addDays(local.date, -afterDays);

  // SISU returns at most 250 rows per page, so page through everything.
  const phoneBook = await getPhoneBook(env);
  const rows = [];
  for (let page = 1; page <= 20; page++) {
    const body = await sisu(env, "/v2/team/get-team-clients", {
      method: "POST",
      body: JSON.stringify({
        team_id: Number(env.SISU_TEAM_ID),
        agent_id: Number(env.SISU_ADMIN_AGENT_ID),
        filter: { client_filter: "all", per_page: 250, page, date_filters: { appt_set_dt: { start_date: start, end_date: end } } },
      }),
    });
    rows.push(...(body.clients || []));
    if (!body.pagination || !body.pagination.has_next) break;
  }
  const open = rows.filter((c) => c.appt_set_dt && !c.appt_dt && c.status === "N");
  const agents = await getAgents(env);

  // Close check-ins that SISU shows are already resolved (marked met / archived by hand) or that aged
  // out of the look-back window, so nobody keeps getting nightly texts about them.
  const openIds = new Set(open.map((c) => String(c.client_id)));
  const closed = mode === "live" ? await closeResolvedCheckins(env, openIds) : 0;

  const candidates = [];
  let created = 0;
  for (const c of open) {
    const agent = agents.get(String(c.agent_id));
    const apptSet = isoDate(c.appt_set_dt);
    const already = await env.STATE.get(`asked:${c.client_id}`);
    const allowed = clientAllowed(env, c.client_id);
    // Texts go to the personal cell from the office roster, and only after the agent gave consent.
    const entry = phoneBook[String(c.agent_id)];
    const consented = Boolean(entry && entry.cell && entry.consent);
    let status;
    if (already) status = "already asked";
    else if (!allowed) status = "skipped (test mode)";
    else if (!isTestMode(env) && !entry) status = "agent not on roster";
    else if (!isTestMode(env) && !entry.cell) status = "no personal cell on roster";
    else if (!isTestMode(env) && !consented) status = "no consent on file";
    else status = "would text";
    const row = {
      client_id: String(c.client_id),
      client_name: `${c.first_name || ""} ${c.last_name || ""}`.trim(),
      agent: agent ? `${agent.first_name} ${agent.last_name}` : `agent ${c.agent_id}`,
      appt_set: apptSet,
      days_since_set: daysBetween(apptSet, local.date),
      status,
      roster: !entry ? "not on roster" : !entry.cell ? "no cell" : entry.consent ? "consented" : "needs consent",
    };
    candidates.push(row);
    if (mode !== "live" || status !== "would text") continue;

    const phone = isTestMode(env) ? normalizePhone(env.TEST_PHONE) : normalizePhone(entry.cell);
    if (!phone) { row.status = isTestMode(env) ? "no TEST_PHONE set" : "bad cell number on roster"; continue; }

    const record = {
      client_id: row.client_id, client_name: row.client_name, agent_id: String(c.agent_id),
      agent_first_name: (agent && agent.first_name) || "", appt_date: "unknown", appt_label: `(set ${shortDate(apptSet)})`,
      send_after: eveningOf(env, local.date).toISOString(), sent_count: 0, last_sent_at: null, last_reply: null,
      created: new Date().toISOString(), source: "watcher",
    };
    const pending = (await getPending(env, phone)).filter((p) => p.client_id !== record.client_id);
    pending.push(record);
    await putPending(env, phone, pending);
    await env.STATE.put(`asked:${row.client_id}`, new Date().toISOString(), { expirationTtl: ASKED_TTL_SECONDS });
    row.status = "check-in created";
    created++;
  }

  const report = {
    at: new Date().toISOString(), mode, window: { appt_set_from: start, appt_set_to: end },
    sisu_rows: rows.length, open_count: open.length, created, closed, candidates,
  };
  await env.STATE.put("report:last_scan", JSON.stringify(report), { expirationTtl: 7 * 24 * 3600 });
  await writeLog(env, { action: "scan", mode, open_count: open.length, created, closed });
  return { open_count: open.length, created, closed };
}

// Drops watcher check-ins whose client is no longer "set but not met" in the scan window.
async function closeResolvedCheckins(env, openIds) {
  let closed = 0;
  const list = await env.STATE.list({ prefix: "pending:" });
  for (const key of list.keys) {
    const phone = key.name.slice("pending:".length);
    const items = JSON.parse((await env.STATE.get(key.name)) || "[]");
    // Only watcher-created check-ins with an unknown date are tied to the scan; rescheduled or
    // admin-started ones have their own date and are closed by the agent's reply.
    const keep = items.filter((i) => i.source !== "watcher" || i.appt_date !== "unknown" || openIds.has(String(i.client_id)));
    if (keep.length !== items.length) {
      for (const i of items.filter((x) => !keep.includes(x))) {
        await writeLog(env, { action: "closed_resolved_in_sisu", client_id: i.client_id, phone_last4: phone.slice(-4), texts_sent: i.sent_count });
      }
      closed += items.length - keep.length;
      await putPending(env, phone, keep);
    }
  }
  return closed;
}

// Sends every check-in that is due: the first text the evening it was created, then one reminder
// each evening until the agent replies.
async function sendDueReminders(env, now, local) {
  const maxSends = Number(env.MAX_SENDS_PER_RUN || 25);
  let sends = 0, errors = 0, waiting = 0;

  const list = await env.STATE.list({ prefix: "pending:" });
  for (const key of list.keys) {
    const phone = key.name.slice("pending:".length);
    const items = JSON.parse((await env.STATE.get(key.name)) || "[]");
    let changed = false;
    for (const item of items) {
      if (now < new Date(item.send_after || 0)) continue;
      if (sends >= maxSends) { waiting++; continue; } // picked up by the next run
      const n = (item.sent_count || 0) + 1;
      try {
        await sendSms(env, phone, checkinMessage(n, item));
        item.sent_count = n;
        item.last_sent_at = now.toISOString();
        item.send_after = eveningOf(env, addDays(local.date, 1)).toISOString();
        delete item.send_error;
        sends++;
        await writeLog(env, { action: `sent_${n}`, client_id: item.client_id, phone_last4: phone.slice(-4) });
      } catch (err) {
        item.send_error = String(err).slice(0, 200);
        item.send_after = new Date(now.getTime() + HOUR_MS).toISOString(); // back off an hour
        errors++;
        await writeLog(env, { action: `send_${n}_failed`, client_id: item.client_id, phone_last4: phone.slice(-4), error: item.send_error });
      }
      changed = true;
    }
    if (changed) await putPending(env, phone, items);
  }
  return { sends, errors, waiting };
}

function checkinMessage(n, item) {
  const first = item.agent_first_name || "there";
  const appt = `your appt with ${item.client_name} ${item.appt_label || ""}`.trim();
  if (n === 1) return `Matt Smith Real Estate Group: Hi ${first}, how did ${appt} go? Reply with the outcome and day, e.g. "met Tue, signed buyer agreement" or "no show, rescheduling." Reply STOP to opt out.`;
  return `Matt Smith Real Estate Group reminder: Hi ${first}, we still need the outcome of ${appt}. A quick reply here updates your records. Reply STOP to opt out.`;
}

// EVENING_HOUR (e.g. 6 PM Central) on the given local date.
function eveningOf(env, isoDay) {
  return zonedTime(env, isoDay, Number(env.EVENING_HOUR || 18));
}

// ================================================================ Twilio inbound

async function twilioInbound(request, env) {
  const form = await request.formData();
  const params = {};
  for (const [k, v] of form) params[k] = String(v);

  if (!env.TWILIO_AUTH_TOKEN) {
    console.error("TWILIO_AUTH_TOKEN is not set; refusing inbound request");
    return new Response("Forbidden", { status: 403 });
  }
  const signature = request.headers.get("X-Twilio-Signature") || "";
  if (!(await validTwilioSignature(env.TWILIO_AUTH_TOKEN, request.url, params, signature))) {
    console.warn("invalid Twilio signature");
    return new Response("Forbidden", { status: 403 });
  }

  const phone = normalizePhone(params.From);
  const text = (params.Body || "").trim();
  if (!phone || !text) return twiml(null);
  if (RESERVED_KEYWORDS.has(text.toLowerCase())) return twiml(null);

  const result = await handleReply(env, phone, text, { dryRun: false });
  // Every text we send names the brand, matching the registered sample messages.
  const brand = "Matt Smith Real Estate Group";
  const reply = result.reply && !result.reply.startsWith(brand) ? `${brand}: ${result.reply}` : result.reply;
  return twiml(reply);
}

// ================================================================ Core reply logic

async function handleReply(env, phone, text, { dryRun }) {
  const pending = await getPending(env, phone);
  const base = { phone_last4: phone.slice(-4), text };

  if (pending.length === 0) {
    const out = { action: "no_pending", reply: "Thanks! There's no open appointment check-in for you right now. Questions? Email info@mattsmithrealestategroup.com." };
    await writeLog(env, { ...base, ...out });
    return out;
  }

  const item = pending.length === 1 ? pending[0] : pickByName(pending, text);
  if (!item) {
    const out = { action: "ask_which", reply: `Thanks! Which client is this about: ${pending.map((p) => p.client_name).join(", ")}?` };
    await writeLog(env, { ...base, ...out });
    return out;
  }

  const allowed = clientAllowed(env, item.client_id);
  const effectiveDryRun = dryRun || !allowed;
  // In a dry run nothing is saved: not SISU, not the pending check-in list.
  const removePending = effectiveDryRun ? async () => {} : removePendingItem;
  const updatePending = effectiveDryRun ? async () => {} : updatePendingItem;
  const finish = async (out) => {
    if (effectiveDryRun) { out.dry_run = true; out.reply = `[TEST - nothing saved] ${out.reply}`; }
    await writeLog(env, { ...base, ...out });
    return out;
  };

  const today = todayInfo(env);
  let parsed;
  try {
    parsed = await readReplyWithGrok(env, { today, client: item.client_name, appt_date: item.appt_date || "unknown", previous_reply: item.last_reply, reply: text });
  } catch (err) {
    console.error("grok failed", String(err));
    return finish({ action: "grok_error", client_id: item.client_id, error: String(err), reply: "Thanks, got your message. We'll follow up shortly." });
  }

  const name = item.client_name;
  const combinedReply = item.last_reply ? `${item.last_reply} / ${text}` : text;
  const clarify = async (question) => {
    await updatePending(env, phone, item.client_id, { last_reply: combinedReply });
    return finish({ action: "clarify", client_id: item.client_id, parsed, reply: question });
  };
  const defaultAsk = `Sorry, I didn't catch that. How did your appt with ${name} go? e.g. "met Tue, signed buyer agreement" or "no show".`;

  // Anything ambiguous: ask, change nothing in SISU.
  const minConf = Number(env.MIN_CONFIDENCE || 0.75);
  if (parsed.outcome === "unclear" || parsed.other_client_mentioned || Number(parsed.confidence || 0) < minConf) {
    return clarify(parsed.clarifying_question || defaultAsk);
  }

  if (parsed.outcome === "met") {
    const metDate = parsed.appt_met_date || (item.appt_date && item.appt_date !== "unknown" ? item.appt_date : null);
    if (!metDate) return clarify(parsed.clarifying_question || `Great! What day did you meet with ${name}?`);
    const updates = { appt_dt: metDate };
    if (parsed.signed === true) updates.signed_dt = parsed.signed_date || metDate;

    const sisuResult = effectiveDryRun
      ? { dry_run: true, would_write: updates, reason: allowed ? "dry_run requested" : "client not in ALLOWED_CLIENT_IDS (test mode)" }
      : await updateSisuClient(env, item.client_id, updates);

    if (sisuResult.error) {
      return finish({ action: "sisu_error", client_id: item.client_id, parsed, sisu: sisuResult, reply: `Thanks! Got it for ${name}, but SISU didn't accept the update. The team will fix it.` });
    }
    await removePending(env, phone, item.client_id);

    const agreement = parsed.agreement_type === "listing_agreement" ? "Listing agreement" : parsed.agreement_type === "buyer_agreement" ? "Buyer agreement" : "Agreement";
    const label = (field) => (field === "appt_dt" ? "Appt met" : `${agreement} signed`);
    // In a dry run, report what would be written.
    const written = sisuResult.dry_run ? updates : sisuResult.written || {};
    const skipped = sisuResult.skipped || {};
    const done = Object.entries(written).map(([f, v]) => `${label(f)} ${shortDate(v)} ✅`);
    const kept = Object.entries(skipped).map(([f, v]) => `${label(f)} ${shortDate(isoDate(v))}`);
    const nextNote = parsed.next_step ? ` Next: ${parsed.next_step}.` : "";
    let reply;
    if (done.length && kept.length) reply = `Got it, SISU updated for ${name}: ${done.join(", ")}. Already in SISU, left as is: ${kept.join(", ")}.${nextNote}`;
    else if (done.length) reply = `Got it, SISU updated for ${name}: ${done.join(", ")}.${nextNote}`;
    else reply = `Thanks! SISU already had ${name}'s dates (${kept.join(", ")}), so I left them as is. If those are wrong, let the team know.${nextNote}`;
    return finish({ action: done.length ? "updated" : "already_set", client_id: item.client_id, parsed, sisu: sisuResult, reply });
  }

  if (parsed.outcome === "rescheduled") {
    if (!parsed.reschedule_date) return clarify(parsed.clarifying_question || `Got it. What day is the new appt with ${name}?`);
    await updatePending(env, phone, item.client_id, {
      appt_date: parsed.reschedule_date, appt_label: `on ${shortDate(parsed.reschedule_date)}`,
      send_after: eveningOf(env, parsed.reschedule_date).toISOString(), sent_count: 0, last_sent_at: null, last_reply: null,
    });
    return finish({ action: "rescheduled", client_id: item.client_id, parsed, reply: `Got it, ${name} moved to ${shortDate(parsed.reschedule_date)}. I'll check back after that appt.` });
  }

  if (parsed.outcome === "no_show") {
    await removePending(env, phone, item.client_id);
    return finish({ action: "no_show", client_id: item.client_id, parsed, reply: `Thanks, noted ${name} as a no-show. If you rebook, reply with the new date.` });
  }

  if (parsed.outcome === "cancelled") {
    await removePending(env, phone, item.client_id);
    return finish({ action: "cancelled", client_id: item.client_id, parsed, reply: `Thanks, noted ${name} as cancelled.` });
  }

  return clarify(defaultAsk);
}

function pickByName(pending, text) {
  const lower = text.toLowerCase();
  const hits = pending.filter((p) =>
    String(p.client_name).toLowerCase().split(/\s+/).some((t) => t.length > 2 && lower.includes(t))
  );
  return hits.length === 1 ? hits[0] : null;
}

function isTestMode(env) {
  return !String(env.ALLOWED_CLIENT_IDS || "").split(",").map((s) => s.trim()).includes("*");
}

function clientAllowed(env, clientId) {
  const list = String(env.ALLOWED_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes("*") || list.includes(String(clientId));
}

// ================================================================ Grok

async function readReplyWithGrok(env, { today, client, appt_date, previous_reply, reply }) {
  let user = `today: ${today.date} (${today.weekday})\nclient: ${client}\nappt_date: ${appt_date}`;
  if (previous_reply) user += `\nprevious_reply: ${previous_reply}`;
  user += `\nreply: ${reply}`;
  const res = await fetch(XAI_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.XAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.GROK_MODEL, temperature: 0, max_tokens: 400, response_format: { type: "json_object" },
      messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: user }],
    }),
  });
  if (!res.ok) throw new Error(`xAI HTTP ${res.status}`);
  const data = await res.json();
  return JSON.parse(data.choices[0].message.content);
}

// ================================================================ SISU

async function sisu(env, path, init = {}) {
  const res = await fetch(`${SISU_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Basic ${env.SISU_API_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  // SISU reports errors in the body: status_code 0 = OK.
  if (!res.ok || (body.status_code !== undefined && Number(body.status_code) !== 0)) {
    throw new Error(`SISU ${path} HTTP ${res.status} status_code ${body.status_code} ${body.status || ""}`.trim());
  }
  return body;
}

async function getSisuClient(env, clientId) {
  return (await sisu(env, `/v1/client/edit-client/${encodeURIComponent(clientId)}`)).client;
}

// Office roster phone book: { "<sisu agent id>": { name, cell, consent, consent_date } }.
// Normally synced hourly from the "Texting Roster" Google Sheet (syncRoster); can also be
// uploaded by hand with POST /admin/agent-phones (upload-agent-phones.ps1) as a fallback.
async function getPhoneBook(env) {
  return JSON.parse((await env.STATE.get("config:agent_phones")) || "{}");
}

// ================================================================ Texting Roster (Google Sheet)

// Reads the Texting Roster sheet, matches each row to a SISU agent (by email, then name),
// and replaces the phone book. Also reports rows that didn't match and SISU agents missing
// from the sheet, so admins can see who still needs to be added.
async function syncRoster(env) {
  if (!env.GOOGLE_SA_JSON || !env.ROSTER_SHEET_ID) return { skipped: "Google Sheet not configured" };

  const token = await googleAccessToken(env);
  const range = encodeURIComponent(`${env.ROSTER_TAB || "Texting Roster"}!A1:Z1000`);
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.ROSTER_SHEET_ID}/values/${range}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Sheets HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const values = (await res.json()).values || [];
  if (values.length < 2) throw new Error("Texting Roster sheet is empty");

  const header = values[0].map((h) => String(h).trim().toLowerCase());
  const col = (test) => header.findIndex(test);
  const iName = col((h) => h === "name" || h === "agent" || h === "agent name");
  const iEmail = col((h) => h.includes("email"));
  const iCell = col((h) => h.includes("cell") || (h.includes("phone") && !h.includes("fub")));
  const iConsent = col((h) => h.startsWith("consent") && !h.includes("date"));
  const iDate = col((h) => h.includes("consent") && h.includes("date"));
  const iBy = col((h) => h.includes("collected"));
  if (iEmail < 0 || iCell < 0 || iConsent < 0) throw new Error("sheet needs Email, Personal Cell and Consent columns");

  const agents = await getAgents(env);
  const byEmail = new Map();
  const byName = new Map();
  for (const a of agents.values()) {
    if (a.email) byEmail.set(String(a.email).trim().toLowerCase(), a);
    byName.set(`${a.first_name} ${a.last_name}`.trim().toLowerCase(), a);
  }

  const book = {};
  const unmatched = [];
  const badCells = [];
  for (const row of values.slice(1)) {
    const get = (i) => (i >= 0 && row[i] !== undefined ? String(row[i]).trim() : "");
    const name = get(iName);
    const email = get(iEmail).toLowerCase();
    if (!name && !email) continue;
    const agent = byEmail.get(email) || byName.get(name.toLowerCase());
    if (!agent) { unmatched.push(name || email); continue; }
    const cell = normalizePhone(get(iCell));
    if (get(iCell) && !cell) badCells.push(name || email);
    book[String(agent.agent_id)] = {
      name: name || `${agent.first_name} ${agent.last_name}`,
      cell: cell || "",
      consent: /^(y|yes|true|x|✓|✔)$/i.test(get(iConsent)),
      consent_date: get(iDate),
      collected_by: get(iBy),
    };
  }

  // Duplicate SISU profiles for one person, e.g. "265708:268140" (Heidi = Haidemarie Allen).
  for (const pair of String(env.AGENT_ALIASES || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [alias, target] = pair.split(":").map((s) => s.trim());
    if (book[target] && !book[alias]) book[alias] = book[target];
  }

  if (Object.keys(book).length === 0) throw new Error("no sheet rows matched a SISU agent; phone book left unchanged");
  await env.STATE.put("config:agent_phones", JSON.stringify(book));

  const ignore = /referral|recruiting/i;
  const missing = [...agents.values()]
    .filter((a) => !book[String(a.agent_id)] && !ignore.test(`${a.first_name} ${a.last_name} ${a.email || ""}`))
    .map((a) => `${a.first_name} ${a.last_name}`);
  const entries = Object.values(book);
  const report = {
    at: new Date().toISOString(),
    sheet_rows: values.length - 1,
    matched: entries.length,
    consented: entries.filter((e) => e.cell && e.consent).length,
    needs_consent: entries.filter((e) => e.cell && !e.consent).map((e) => e.name),
    no_cell: entries.filter((e) => !e.cell).map((e) => e.name),
    bad_cell_numbers: badCells,
    sheet_rows_not_in_sisu: unmatched,
    sisu_agents_not_on_sheet: missing,
  };
  await env.STATE.put("report:roster_sync", JSON.stringify(report));
  return { matched: report.matched, consented: report.consented, sisu_agents_not_on_sheet: missing.length };
}

// OAuth access token for the Google service account (read-only Sheets scope), signed with WebCrypto.
async function googleAccessToken(env) {
  const sa = JSON.parse(env.GOOGLE_SA_JSON);
  const now = Math.floor(Date.now() / 1000);
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${claims}`)));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${b64url(sig)}` }),
  });
  if (!res.ok) throw new Error(`Google token HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).access_token;
}

async function getAgents(env) {
  const agents = (await sisu(env, `/v1/team/get-team-agents?team_id=${env.SISU_TEAM_ID}`)).agents || [];
  return new Map(agents.map((a) => [String(a.agent_id), a]));
}

// Only fills fields that are empty in SISU; never overwrites an existing date.
async function updateSisuClient(env, clientId, updates) {
  try {
    const current = await getSisuClient(env, clientId);
    const write = {};
    const skipped = {};
    for (const [field, value] of Object.entries(updates)) {
      if (current[field]) skipped[field] = current[field];
      else write[field] = value;
    }
    if (Object.keys(write).length === 0) return { written: {}, skipped };
    await sisu(env, `/v1/client/edit-client/${encodeURIComponent(clientId)}`, {
      method: "PUT",
      body: JSON.stringify({ first_name: current.first_name, last_name: current.last_name, type_id: current.type_id, ...write }),
    });
    const after = await getSisuClient(env, clientId);
    return { written: write, skipped, verified: Object.keys(write).every((f) => Boolean(after[f])) };
  } catch (err) {
    console.error("sisu update failed", String(err));
    return { error: String(err) };
  }
}

// ================================================================ Admin

async function adminStart(request, env) {
  const body = await request.json();
  if (!body.client_id) return json({ error: "client_id required" }, 400);

  const client = await getSisuClient(env, body.client_id);
  const clientName = `${client.first_name || ""} ${client.last_name || ""}`.trim();
  let phone = normalizePhone(body.agent_phone);
  let agentFirst = body.agent_first_name || "";
  if (!phone || !agentFirst) {
    const agent = (await getAgents(env)).get(String(client.agent_id));
    if (!phone) phone = normalizePhone(agent && agent.mobile_phone);
    if (!agentFirst) agentFirst = (agent && agent.first_name) || "";
  }
  if (!phone) return json({ error: "no agent phone found; pass agent_phone" }, 400);

  const apptDate = body.appt_date || todayInfo(env).date;
  const record = {
    client_id: String(body.client_id), client_name: clientName, agent_id: String(client.agent_id), agent_first_name: agentFirst,
    appt_date: apptDate, appt_label: apptDate === "unknown" ? "" : `on ${shortDate(apptDate)}`,
    send_after: new Date().toISOString(), sent_count: 0, last_sent_at: null, last_reply: null,
    created: new Date().toISOString(), source: "admin",
  };

  let sent = false;
  let sendError = null;
  if (body.send === true) {
    try { await sendSms(env, phone, checkinMessage(1, record)); sent = true; } catch (err) { sendError = String(err); }
  }
  // Treat as already asked either way; daily reminders start tomorrow evening.
  record.sent_count = 1;
  record.last_sent_at = new Date().toISOString();
  record.send_after = eveningOf(env, addDays(todayInfo(env).date, 1)).toISOString();
  const pending = (await getPending(env, phone)).filter((p) => p.client_id !== record.client_id);
  pending.push(record);
  await putPending(env, phone, pending);
  await writeLog(env, { action: "start", client_id: record.client_id, phone_last4: phone.slice(-4), sent, sendError });
  return json({ ok: true, client_name: clientName, appt_date: apptDate, phone_last4: phone.slice(-4), pending_for_agent: pending.length, sent, send_error: sendError });
}

async function adminSimulate(request, env) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  if (!phone || !body.text) return json({ error: "phone and text required" }, 400);
  return json(await handleReply(env, phone, String(body.text), { dryRun: body.dry_run !== false }));
}

async function adminClear(request, env) {
  const body = await request.json();
  const phone = normalizePhone(body.phone);
  if (!phone) return json({ error: "phone required" }, 400);
  await env.STATE.delete(`pending:${phone}`);
  return json({ ok: true });
}

async function adminRunSchedule(request, env) {
  const body = await request.json().catch(() => ({}));
  return json(await runSchedule(env, { forceScan: body.force_scan === true, ignoreHours: body.ignore_hours === true }));
}

async function adminPending(env) {
  const list = await env.STATE.list({ prefix: "pending:" });
  const out = [];
  for (const k of list.keys) {
    const items = JSON.parse((await env.STATE.get(k.name)) || "[]");
    out.push({ phone_last4: k.name.slice(-4), items: items.map((i) => ({ client_id: i.client_id, client_name: i.client_name, appt_label: i.appt_label, sent_count: i.sent_count, send_after: i.send_after, send_error: i.send_error })) });
  }
  return json(out);
}

async function adminLog(env) {
  const list = await env.STATE.list({ prefix: "log:", limit: 25 });
  const out = [];
  for (const k of list.keys) out.push(JSON.parse((await env.STATE.get(k.name)) || "{}"));
  return json(out);
}

async function adminPutPhones(request, env) {
  const body = await request.json();
  const clean = {};
  for (const [id, e] of Object.entries(body || {})) {
    const cell = normalizePhone(e.cell);
    clean[String(id)] = { name: String(e.name || ""), cell: cell || "", consent: e.consent === true, consent_date: String(e.consent_date || "") };
  }
  await env.STATE.put("config:agent_phones", JSON.stringify(clean));
  await writeLog(env, { action: "phone_book_uploaded", agents: Object.keys(clean).length });
  return adminPhonesSummary(env);
}

// Counts only; never returns the numbers themselves.
async function adminPhonesSummary(env) {
  const book = await getPhoneBook(env);
  const entries = Object.values(book);
  return json({
    agents: entries.length,
    with_cell: entries.filter((e) => e.cell).length,
    consented: entries.filter((e) => e.cell && e.consent).length,
    awaiting_consent: entries.filter((e) => e.cell && !e.consent).map((e) => e.name),
  });
}

async function adminScanReport(env) {
  return json(JSON.parse((await env.STATE.get("report:last_scan")) || "{}"));
}

async function health(request, env, url) {
  if (url.searchParams.get("deep") !== "1") return json({ ok: true });
  if (!(await adminOk(request, env))) return json({ error: "unauthorized" }, 401);
  const checks = {};
  try { checks.sisu = (await sisu(env, "/v1/ping-test")).status; } catch (e) { checks.sisu = String(e); }
  try {
    const r = await fetch("https://api.x.ai/v1/api-key", { headers: { Authorization: `Bearer ${env.XAI_API_KEY}` } });
    checks.xai = r.ok ? "OK" : `HTTP ${r.status}`;
  } catch (e) { checks.xai = String(e); }
  checks.twilio_auth_token_set = Boolean(env.TWILIO_AUTH_TOKEN);
  checks.twilio_send_ready = Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_MESSAGING_SERVICE_SID);
  checks.watcher_mode = env.WATCHER_MODE;
  checks.test_mode = isTestMode(env);
  checks.test_phone_set = Boolean(env.TEST_PHONE);
  checks.allowed_client_ids = env.ALLOWED_CLIENT_IDS;
  return json(checks);
}

// ================================================================ Twilio send / verify

async function sendSms(env, to, body) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_MESSAGING_SERVICE_SID) {
    throw new Error("Twilio sending is not configured yet");
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, MessagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID, Body: body }),
  });
  if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function validTwilioSignature(authToken, url, params, signature) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey("raw", enc.encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  let bin = "";
  for (const b of mac) bin += String.fromCharCode(b);
  return safeEqual(btoa(bin), signature);
}

// ================================================================ State (KV)

async function getPending(env, phone) {
  return JSON.parse((await env.STATE.get(`pending:${phone}`)) || "[]");
}

async function putPending(env, phone, items) {
  if (items.length === 0) await env.STATE.delete(`pending:${phone}`);
  else await env.STATE.put(`pending:${phone}`, JSON.stringify(items));
}

async function removePendingItem(env, phone, clientId) {
  await putPending(env, phone, (await getPending(env, phone)).filter((p) => p.client_id !== String(clientId)));
}

async function updatePendingItem(env, phone, clientId, patch) {
  const items = (await getPending(env, phone)).map((p) => (p.client_id === String(clientId) ? { ...p, ...patch } : p));
  await putPending(env, phone, items);
}

async function writeLog(env, entry) {
  // Reverse timestamp so the newest entries list first.
  const key = `log:${String(9999999999999 - Date.now()).padStart(13, "0")}:${crypto.randomUUID().slice(0, 8)}`;
  await env.STATE.put(key, JSON.stringify({ at: new Date().toISOString(), ...entry }), { expirationTtl: LOG_TTL_SECONDS });
}

// ================================================================ Helpers

async function adminOk(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || !header.startsWith("Bearer ")) return false;
  return safeEqual(header.slice(7), env.ADMIN_TOKEN);
}

function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

function localParts(env, date) {
  const tz = env.TZ_NAME || "America/Chicago";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(date).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

// The UTC instant for a local wall-clock hour on a local date (e.g. 5 PM Central on 2026-11-27).
function zonedTime(env, isoDay, hour) {
  const [y, m, d] = isoDay.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour);
  const lp = localParts(env, new Date(guess));
  const [ly, lm, ld] = lp.date.split("-").map(Number);
  const offsetMs = Date.UTC(ly, lm - 1, ld, lp.hour, lp.minute) - guess;
  return new Date(guess - offsetMs);
}

function todayInfo(env) {
  const tz = env.TZ_NAME || "America/Chicago";
  const now = new Date();
  return {
    date: localParts(env, now).date,
    weekday: new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(now),
  };
}

function addDays(isoDay, n) {
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / (24 * HOUR_MS));
}

// SISU dates look like "Tue, 24 Nov 2026 00:00:00 GMT"; return "2026-11-24".
function isoDate(sisuDate) {
  const t = Date.parse(sisuDate);
  return Number.isNaN(t) ? String(sisuDate) : new Date(t).toISOString().slice(0, 10);
}

function shortDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[2])}/${Number(m[3])}` : String(iso || "");
}

function twiml(message) {
  const inner = message ? `<Message>${escapeXml(message)}</Message>` : "";
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, {
    headers: { "Content-Type": "text/xml; charset=utf-8" },
  });
}

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}
