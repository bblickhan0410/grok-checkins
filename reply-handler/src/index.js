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
        if (request.method === "GET" && url.pathname === "/admin/flags") return adminFlags(env);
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

  // Scan SISU (and re-read the Texting Roster sheet) at most once an hour, and always right before
  // the first texts of the evening, so an outcome recorded in SISU before 6 PM cancels that text.
  const lastScan = Number((await env.STATE.get("meta:last_scan")) || 0);
  const firstEveningRun = sendHours && lastScan < eveningOf(env, local.date).getTime();
  if (forceScan || firstEveningRun || now.getTime() - lastScan > 55 * 60 * 1000) {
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
  // Actual appointment dates come from Follow Up Boss (SISU only knows when it was set).
  // Refreshed hourly during the day; the evening runs reuse the cached copy to stay light.
  const fub = await getFubAppointments(env, local);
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
  const unsignedIds = new Set(rows.filter((c) => c.appt_dt && !c.signed_dt && c.status === "N").map((c) => String(c.client_id)));
  const closed = mode === "live" ? await closeResolvedCheckins(env, openIds, unsignedIds) : 0;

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
    const clientName = `${c.first_name || ""} ${c.last_name || ""}`.trim();
    const fubMatch = matchFubAppointment(fub, c.email, clientName, apptSet);
    // First text: 6 PM on the FUB appointment day, or tonight if that day has passed or no match.
    const firstTextDay = fubMatch && fubMatch.date > local.date ? fubMatch.date : local.date;
    const row = {
      client_id: String(c.client_id),
      client_name: clientName,
      agent: agent ? `${agent.first_name} ${agent.last_name}` : `agent ${c.agent_id}`,
      appt_set: apptSet,
      days_since_set: daysBetween(apptSet, local.date),
      fub_appt_date: fubMatch ? fubMatch.date : null,
      fub_appt_type: fubMatch ? fubMatch.type : null,
      fub_match: fubMatch ? fubMatch.by : "none",
      first_text_on: firstTextDay,
      status,
      roster: !entry ? "not on roster" : !entry.cell ? "no cell" : entry.consent ? "consented" : "needs consent",
    };
    candidates.push(row);
    if (mode !== "live" || status !== "would text") continue;

    const phone = isTestMode(env) ? normalizePhone(env.TEST_PHONE) : normalizePhone(entry.cell);
    if (!phone) { row.status = isTestMode(env) ? "no TEST_PHONE set" : "bad cell number on roster"; continue; }

    const record = {
      client_id: row.client_id, client_name: row.client_name, agent_id: String(c.agent_id),
      agent_first_name: (agent && agent.first_name) || "",
      // With a FUB match we know the real appointment day, so "met" alone needs no "which day?".
      appt_date: fubMatch ? fubMatch.date : "unknown",
      appt_label: fubMatch ? `on ${shortDate(fubMatch.date)}` : `(set ${shortDate(apptSet)})`,
      appt_set: apptSet, fub_match: row.fub_match,
      appt_type: fubMatch ? fubMatch.type : "", lead_source: c.lead_type || "", client_type: c.type_id || "",
      send_after: eveningOf(env, firstTextDay).toISOString(), sent_count: 0, last_sent_at: null, last_reply: null,
      active: false, created: new Date().toISOString(), source: "watcher",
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

// ================================================================ Follow Up Boss appointment dates

// Index of FUB appointments in a window around today, keyed by client email and client name:
// { "e:<email>": [{date, type, created}], "n:<first last>": [...] }. Cached in KV for a day and
// refreshed at most hourly, and never during the evening send window.
async function getFubAppointments(env, local) {
  const cached = JSON.parse((await env.STATE.get("cache:fub_appts")) || "null");
  const evening = local.hour >= Number(env.EVENING_HOUR || 18);
  if (!env.FUB_API_KEY) return cached ? cached.index : {};
  if (cached && (evening || Date.now() - cached.at < 55 * 60 * 1000)) return cached.index;
  try {
    const auth = `Basic ${btoa(`${env.FUB_API_KEY}:`)}`;
    const start = addDays(local.date, -Number(env.CHECKIN_MAX_AGE_DAYS || 60) - 7);
    const end = addDays(local.date, 120);
    const index = {};
    for (let offset = 0, page = 0; page < 15; page++, offset += 100) {
      const res = await fetch(`https://api.followupboss.com/v1/appointments?start=${start}&end=${end}&limit=100&offset=${offset}`, {
        headers: { Authorization: auth, "X-System": "MSREG-Grok-Checkins" },
      });
      if (!res.ok) throw new Error(`FUB HTTP ${res.status}`);
      const body = await res.json();
      for (const a of body.appointments || []) {
        if (!a.start) continue;
        const entry = { date: localParts(env, new Date(a.start)).date, type: a.type || "", created: String(a.created || "").slice(0, 10) };
        for (const inv of a.invitees || []) {
          if (!inv.personId) continue; // agents are userIds; clients are personIds
          if (inv.email) (index[`e:${String(inv.email).trim().toLowerCase()}`] ||= []).push(entry);
          if (inv.name) (index[`n:${normName(inv.name)}`] ||= []).push(entry);
        }
      }
      if ((body.appointments || []).length < 100) break;
    }
    await env.STATE.put("cache:fub_appts", JSON.stringify({ at: Date.now(), index }), { expirationTtl: 2 * 24 * 3600 });
    return index;
  } catch (err) {
    console.error("FUB appointments failed", String(err));
    return cached ? cached.index : {};
  }
}

function normName(s) {
  return String(s || "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
}

// The FUB appointment that goes with a SISU "appointment set": among that client's FUB appointments
// starting on or after the set date, prefer one BOOKED within 3 days of the set date (the same
// booking), else the earliest. Matched by client email first, then by name.
function matchFubAppointment(index, email, name, apptSet) {
  const tryKey = (key, by) => {
    const hits = (index[key] || []).filter((a) => a.date >= addDays(apptSet, -1)).sort((x, y) => (x.date < y.date ? -1 : 1));
    if (!hits.length) return null;
    const sameBooking = hits.find((a) => a.created && Math.abs(daysBetween(a.created, apptSet)) <= 3);
    return { ...(sameBooking || hits.at(0)), by: sameBooking ? by : `${by}, booked later` };
  };
  return (email && tryKey(`e:${String(email).trim().toLowerCase()}`, "email")) || (name && tryKey(`n:${normName(name)}`, "name")) || null;
}

const isSigningStage = (i) => i.stage === "ask_signed" || i.stage === "sign_followup";

// Drops watcher check-ins SISU shows are settled: an outcome check-in once the appointment is marked
// met (or archived), a signing follow-up once a Signed Date appears (or archived), or either one
// once it ages out of the scan window.
async function closeResolvedCheckins(env, openIds, unsignedIds) {
  let closed = 0;
  for (const phone of await listPendingPhones(env)) {
    const items = await getPending(env, phone);
    // Admin-started test check-ins are closed by a reply.
    const keep = items.filter((i) => i.source !== "watcher" || (isSigningStage(i) ? unsignedIds : openIds).has(String(i.client_id)));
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

// One check-in at a time per agent. Each evening an agent gets ONE text: a reminder about the
// check-in they're already working on (the "active" one), or else the first text for their oldest
// open appointment. When they reply, the confirmation carries the next appointment (nextInQueue),
// so an agent with a backlog clears it as one conversation instead of getting a pile of texts.
async function sendDueReminders(env, now, local) {
  const maxSends = Number(env.MAX_SENDS_PER_RUN || 25);
  let sends = 0, errors = 0, waiting = 0;

  for (const phone of await listPendingPhones(env)) {
    const items = await getPending(env, phone);
    const due = (i) => now >= new Date(i.send_after || 0);
    let item = items.find((i) => i.active);
    if (!item) item = queueOrder(items.filter(due)).at(0);
    if (!item || !due(item)) continue;
    if (sends >= maxSends) { waiting++; continue; } // picked up by the next run

    const n = (item.sent_count || 0) + 1;
    try {
      const msg = await withOptOutNotice(env, phone, checkinMessage(n, item, items.length, local.date));
      await sendSms(env, phone, msg);
      for (const i of items) i.active = i === item;
      item.history = [...(item.history || []), { w: "us", t: msg }].slice(-12);
      item.followups = 0;
      item.sent_count = n;
      item.last_sent_at = now.toISOString();
      item.send_after = eveningOf(env, addDays(local.date, 1)).toISOString();
      delete item.send_error;
      sends++;
      await writeLog(env, { action: `sent_${n}`, client_id: item.client_id, phone_last4: phone.slice(-4), open_for_agent: items.length });
    } catch (err) {
      item.send_error = String(err).slice(0, 200);
      item.send_after = new Date(now.getTime() + HOUR_MS).toISOString(); // back off an hour
      errors++;
      await writeLog(env, { action: `send_${n}_failed`, client_id: item.client_id, phone_last4: phone.slice(-4), error: item.send_error });
    }
    await putPending(env, phone, items);
  }
  return { sends, errors, waiting };
}

// Appointment outcomes before signing follow-ups; oldest appointment first within each.
function queueOrder(items) {
  const key = (i) => `${isSigningStage(i) || i.stage === "resched_followup" ? 1 : 0}|${i.appt_set || ""}|${i.created || ""}`;
  return [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

// Seller or buyer: SISU's client type ("s"/"b"), or for older check-ins the FUB appointment type.
// Both sides use SISU's Signed Date; only the wording differs.
const isSeller = (i) => (i.client_type ? i.client_type === "s" : /seller|listing/i.test(i.appt_type || ""));
const agreementOf = (i) => (isSeller(i) ? "listing agreement" : "buyer agreement");
const agreementLabel = (parsed, i) =>
  parsed.agreement_type === "listing_agreement" ? "Listing agreement"
  : parsed.agreement_type === "buyer_agreement" ? "Buyer agreement"
  : isSeller(i) ? "Listing agreement" : "Buyer agreement";

// Seller whose listing agreement is going out for signature: thank them, remind them about the
// SISU Met form, and close the check-in (Melanie tracks the signature so she can order photos).
const MET_FORM_REMINDER = "Reminder: please fill out your SISU Met form for Melanie.";
const SENT_OUT = /\b(send|sending|sent|being sent|docusign|dotloop|out for signature|waiting on signatures?)\b/i;
const listingGoingOut = (item, text, parsed) =>
  isSeller(item) && (SENT_OUT.test(text || "") || SENT_OUT.test(parsed.next_step || ""));

// The agent says the lead is gone ("lost", "went with another agent", "not moving").
const LOST_RE = /\b(lost|no longer|not working with|went with another|another agent|not moving|dead lead|fell through)\b/i;
const reschedQuestion = (item) => `did the appt with ${item.client_name} get rescheduled? Reply with the new date, or "lost" if they're no longer working with you.`;

// Carrier rules: the first text to a number must say how to opt out. Later texts skip it to stay short
// (STOP still works on every text; Twilio handles it).
async function withOptOutNotice(env, phone, msg) {
  if (/reply stop/i.test(msg)) return msg;
  const key = `optout_notice:${phone}`;
  if (await env.STATE.get(key)) return msg;
  await env.STATE.put(key, new Date().toISOString());
  return `${msg}${/[.?!)]$/.test(msg) ? "" : "."} Reply STOP to opt out.`;
}

function checkinMessage(n, item, openCount = 1, today = "") {
  const first = item.agent_first_name || "there";
  if (item.stage === "resched_followup") {
    return `Hi ${first}, ${reschedQuestion(item)} - Matt Smith Real Estate Group`;
  }
  if (isSigningStage(item)) {
    return `Hi ${first}, did ${item.client_name} sign the ${agreementOf(item)} yet? - Matt Smith Real Estate Group`;
  }
  const appt = `your appt with ${item.client_name} ${item.appt_label || ""}`.trim();
  const queueNote = openCount > 1 ? ` (1 of ${openCount} open appts)` : "";
  // Short and plain; the opt-out line is added to the first text a number ever gets (withOptOutNotice).
  if (n === 1) return `Hi ${first}, how did ${appt} go?${queueNote} - Matt Smith Real Estate Group`;
  return `Hi ${first}, just following up: how did ${appt} go?${queueNote} - Matt Smith Real Estate Group`;
}

// After a check-in is resolved by a reply: make the agent's next due appointment the active one and
// return the question to append to the confirmation text (or "" when they're all caught up).
async function nextInQueue(env, phone, justHandledId = null, change = null) {
  const now = new Date();
  // Apply the caller's change (close or park the handled check-in) and pick the next one, then
  // save once.
  let items = await getPending(env, phone);
  if (change) items = change(items).map((i) => (i.client_id === String(justHandledId) ? { ...i, active: false } : i));
  // Never "next" the client the agent just answered about.
  const next = queueOrder(items.filter((i) => !i.active && i.client_id !== String(justHandledId) && now >= new Date(i.send_after || 0))).at(0);
  if (!next) {
    if (change) await putPending(env, phone, items);
    return "";
  }
  // Count only appointments still waiting today, not ones parked until tomorrow.
  const waitingNow = items.filter((i) => now >= new Date(i.send_after || 0) || i === next).length;
  const left = waitingNow > 1 ? ` (${waitingNow} left)` : "";
  const question = next.stage === "resched_followup" ? `Next: ${reschedQuestion(next)}${left}`
    : isSigningStage(next)
    ?`Next: did ${next.client_name} sign the ${agreementOf(next)} yet? Reply "yes", "not yet", or "no longer working with them."${left}`
    : `Next: how did your appt with ${next.client_name} ${next.appt_label || ""} go?${left}`.replace(/\s+go\?/, " go?");
  for (const i of items) i.active = i === next;
  next.sent_count = (next.sent_count || 0) + 1;
  next.last_sent_at = now.toISOString();
  next.send_after = eveningOf(env, addDays(todayInfo(env).date, 1)).toISOString();
  next.history = [...(next.history || []), { w: "us", t: question }].slice(-12);
  next.followups = 0;
  await putPending(env, phone, items);
  await writeLog(env, { action: `sent_${next.sent_count}_chained`, client_id: next.client_id, phone_last4: phone.slice(-4), open_for_agent: items.length });
  return ` ${question}`;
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
  const reply = result.reply && !result.reply.includes(brand) ? `${result.reply} - ${brand}` : result.reply;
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

  // One agent can have several open check-ins, but only one is "active" (the last one we asked about).
  // A reply goes to the active one unless it names a different open client.
  // With no active one (e.g. right after a skip), use the client we texted about most recently.
  const lastTouched = () => [...pending].sort((a, b) => String(b.last_touch || b.last_sent_at || "").localeCompare(String(a.last_touch || a.last_sent_at || ""))).at(0);
  const item = pending.length === 1 ? pending[0] : pickByName(pending, text) || pending.find((p) => p.active) || lastTouched() || null;
  if (!item) {
    const out = { action: "ask_which", reply: `Thanks! Which client is this about: ${pending.map((p) => p.client_name).join(", ")}?` };
    await writeLog(env, { ...base, ...out });
    return out;
  }

  const allowed = clientAllowed(env, item.client_id);
  // SISU is only written for allowed clients (test mode). A requested dry run saves nothing at all;
  // otherwise the check-in queue (our own storage) is updated even in test mode.
  const effectiveDryRun = dryRun || !allowed;
  const finish = async (out) => {
    if (dryRun) { out.dry_run = true; out.reply = `[TEST - nothing saved] ${out.reply}`; }
    else if (!allowed) { out.dry_run = true; out.reply = `[TEST - SISU not changed] ${out.reply}`; }
    await writeLog(env, { ...base, ...out });
    return out;
  };

  const today = todayInfo(env);
  const clean = cleanReaction(text);
  // The conversation so far about THIS appointment (our texts and the agent's replies), so Grok can
  // read short answers like "yea" or "tuesday" in context. Older check-ins only kept last_reply.
  const history = item.history || (item.last_reply ? [{ w: "agent", t: item.last_reply }] : []);
  let parsed;
  try {
    parsed = await readReplyWithGrok(env, {
      today, client: item.client_name, appt_set: item.appt_set || "unknown", appt_date: item.appt_date || "unknown",
      appt_type: item.appt_type, lead_source: item.lead_source, history, reply: clean,
    });
  } catch (err) {
    console.error("grok failed", String(err));
    return finish({ action: "grok_error", client_id: item.client_id, error: String(err), reply: "Thanks, got your message. We'll follow up shortly." });
  }

  const name = item.client_name;
  const hasApptDate = item.appt_date && item.appt_date !== "unknown";
  // The scheduled day (from FUB, or a reschedule the agent texted) is only assumed when the agent
  // replies ON that day. A reply a day or more later gets asked which day they actually met.
  const knownDate = hasApptDate && item.appt_date === today.date;
  // Safeguard: only trust a met/signed date the agent actually gave (a day word), or the scheduled
  // date when our last text offered it and they confirmed. Grok sometimes picks a day for "last week".
  const agentWords = [...history.filter((h) => h.w === "agent").map((h) => h.t), clean].join(" ");
  const lastUs = [...history].reverse().find((h) => h.w === "us");
  const offeredDate = hasApptDate && lastUs && lastUs.t.includes(`scheduled for ${shortDate(item.appt_date)}`);
  const confirmedOffered = offeredDate && parsed.appt_met_date === item.appt_date;
  if (!knownDate && !mentionsDay(agentWords) && !confirmedOffered) { parsed.appt_met_date = null; parsed.signed_date = null; }

  // Safeguard: a reply that doesn't ask anything is not a question ("Yea" was once read as one).
  if (parsed.outcome === "question" && !/\?|^\s*(when|what|who|whose|which|where|why|how|is|was|did|do|can|could)\b|\bcall me\b|\bcan we talk\b|\btext me later\b/i.test(clean)) {
    parsed.outcome = parsed.appt_met_date || /\b(y|ya|yea|yeah|yes|yep|yup|good|great|went well)\b/i.test(clean) ? "met" : "unclear";
  }
  // A met date the agent actually gave (a day word, checked above) is good enough at a lower
  // confidence: their best recollection beats another follow-up question.
  const dayGiven = parsed.outcome === "met" && parsed.appt_met_date && mentionsDay(agentWords);

  const withHistory = (ours) => [...history, { w: "agent", t: clean }, ...(ours ? [{ w: "us", t: ours }] : [])].slice(-12);
  const maxAsks = Number(env.MAX_FOLLOWUPS || 3);
  const touch = new Date().toISOString();
  // Learning that they met is progress: the follow-up count starts over for the "which day?" question.
  const learnedMet = parsed.outcome === "met" && !item.known_met;
  const askedSoFar = learnedMet ? 0 : Number(item.followups || 0);

  // Park this appointment until tomorrow evening and move the agent on to their next one.
  const later = (lead, action = "skipped") => settle({ action, client_id: item.client_id, parsed, reply: lead }, patchThis({
    active: false, followups: 0, last_touch: touch, known_met: item.known_met || parsed.outcome === "met",
    send_after: eveningOf(env, addDays(today.date, 1)).toISOString(), history: withHistory(lead),
  }));
  // Ask a follow-up about this client, at most MAX_FOLLOWUPS times in a row; then move on instead.
  const clarify = async (question) => {
    if (askedSoFar >= maxAsks) return later(`No problem, I'll check back on ${name} tomorrow. Reply anytime with the outcome and day.`, "skipped_after_followups");
    if (!dryRun) await makeActive(env, phone, item.client_id, { followups: askedSoFar + 1, last_touch: touch, known_met: item.known_met || parsed.outcome === "met", history: withHistory(question) });
    return finish({ action: "clarify", client_id: item.client_id, parsed, reply: question });
  };
  // A check-in is settled: apply its change to the agent's queue AND chain their next open
  // appointment onto the confirmation, in ONE storage write (storage allows about one write per
  // second to the same record, so two back-to-back writes could fail).
  const settle = async (out, change) => {
    if (!dryRun) out.reply += await nextInQueue(env, phone, item.client_id, change);
    return finish(out);
  };
  const removeThis = (items) => items.filter((i) => i.client_id !== String(item.client_id));
  const patchThis = (patch) => (items) => items.map((i) => (i.client_id === String(item.client_id) ? { ...i, ...patch } : i));
  const defaultAsk = `Sorry, I didn't catch that. How did your appt with ${name} go? e.g. "met Tue, signed ${agreementOf(item)}", "no show", or "skip" to come back to it later.`;

  // Met but not signed: ask again about signing every evening (SIGN_FOLLOWUP_DAYS apart) until
  // they say yes, say the client is lost, or SISU shows a Signed Date.
  const signFollowUp = (out, metDate) => settle(out, patchThis({
    stage: "sign_followup", met_date: metDate || item.met_date, known_met: true, active: false, followups: 0, last_touch: touch,
    send_after: eveningOf(env, addDays(today.date, Number(env.SIGN_FOLLOWUP_DAYS || 1))).toISOString(),
    history: withHistory(out.reply).slice(-6),
  }));

  // No-show or cancelled: ask weekly (RESCHED_FOLLOWUP_DAYS apart) whether it was rescheduled.
  const reschedFollowUp = (out) => settle(out, patchThis({
    stage: "resched_followup", active: false, followups: 0, last_touch: touch,
    send_after: eveningOf(env, addDays(today.date, Number(env.RESCHED_FOLLOWUP_DAYS || 7))).toISOString(),
    history: withHistory(out.reply).slice(-6),
  }));

  // Answer to "Did they sign an agreement?" (the meeting is already recorded in SISU).
  if (item.stage === "ask_signed" || item.stage === "sign_followup") {
    // "Went with another agent", "not moving", "no longer working with them": stop asking.
    const lost = parsed.outcome === "cancelled" || LOST_RE.test(clean);
    if (lost) {
      return settle({ action: "lost", client_id: item.client_id, parsed, reply: `Thanks, noted. I'll stop asking about ${name}.` }, removeThis);
    }
    // The agent's own yes/no in THIS reply wins over anything earlier in the conversation
    // (an earlier "not ready yet" must not turn today's "yes" into a no).
    const saysYes = /^\s*(y|ya|yes|yep|yeah|yup|signed|they did|she did|he did|they signed|she signed|he signed|at the appt|at the appointment|at appt)\b/i.test(clean);
    const saysNo = /^\s*(no|nope|nah|not yet|not signed|negative|being sent|sending|getting it sent|sent out)\b/i.test(clean);
    const yes = saysYes || (!saysNo && parsed.signed === true);
    const no = !yes && (saysNo || parsed.signed === false || parsed.outcome === "skip");
    if (yes) {
      // A day they name wins. Otherwise: answering right after the meeting = signed at the meeting;
      // answering a later follow-up = signed since their last "not yet", so today.
      const signedDate = (mentionsDay(clean) && parsed.signed_date) || (item.stage === "sign_followup" ? today.date : item.met_date) || today.date;
      const sisuResult = effectiveDryRun
        ? { dry_run: true, would_write: { signed_dt: signedDate } }
        : await updateSisuClient(env, item.client_id, { signed_dt: signedDate });
      if (sisuResult.error) {
        return finish({ action: "sisu_error", client_id: item.client_id, parsed, sisu: sisuResult, reply: `Thanks! Got it for ${name}, but SISU didn't accept the signed date. The team will fix it.` });
      }
      const agreement = agreementLabel(parsed, item);
      const kept = sisuResult.skipped && sisuResult.skipped.signed_dt;
      const reply = kept
        ? `Thanks! SISU already had a signed date for ${name} (${shortDate(isoDate(kept))}), so I left it as is.`
        : `Got it, SISU updated for ${name}: ${agreement} signed ${shortDate(signedDate)} ✅.`;
      return settle({ action: kept ? "signed_already_set" : "signed_updated", client_id: item.client_id, parsed, sisu: sisuResult, reply }, removeThis);
    }
    if (no) {
      const nextNote = parsed.next_step ? ` Noted: ${parsed.next_step}.` : "";
      if (listingGoingOut(item, clean, parsed)) {
        // Melanie tracks the signature from here (to order photos), so the check-in ends.
        return settle({ action: "sent_out_closed", client_id: item.client_id, parsed, reply: `Thanks! Noted the listing agreement for ${name} is going out for signature. ${MET_FORM_REMINDER}` }, removeThis);
      }
      return signFollowUp({ action: "not_signed", client_id: item.client_id, parsed, reply: `Thanks, noted ${name} hasn't signed yet.${nextNote} I'll check back tomorrow.` });
    }
    if (Number(item.followups || 0) >= 1) {
      return signFollowUp({ action: "signed_unanswered", client_id: item.client_id, parsed, reply: `No problem, I'll check back on ${name} tomorrow.` });
    }
    const again = `Just checking: did ${name} sign the ${agreementOf(item)}? Reply "yes" or "not yet."`;
    if (!dryRun) await makeActive(env, phone, item.client_id, { followups: 1, last_touch: touch, history: withHistory(again) });
    return finish({ action: "clarify_signed", client_id: item.client_id, parsed, reply: again });
  }

  // Weekly "did it get rescheduled?" after a no-show or cancellation. Runs until the agent gives a
  // new date, says the lead is lost, or SISU shows it met or archived (closeResolvedCheckins).
  if (item.stage === "resched_followup") {
    if (LOST_RE.test(clean)) {
      return settle({ action: "resched_lost", client_id: item.client_id, parsed, reply: `Thanks, noted. I'll stop asking about ${name}. Please mark them as lost in SISU.` }, removeThis);
    }
    if (!["rescheduled", "met", "question"].includes(parsed.outcome)) {
      return reschedFollowUp({ action: "resched_not_yet", client_id: item.client_id, parsed, reply: `No problem, I'll check back on ${name} next week.` });
    }
    // A new date, a meeting or a question: handled below like any other reply.
  }

  // The agent wants to move on, or can't answer right now.
  if (parsed.outcome === "skip") return later(`No problem, we'll come back to ${name} tomorrow.`);

  // The agent says this client isn't theirs: stop asking them and flag it for the admins.
  if (parsed.outcome === "not_mine") {
    if (!dryRun) {
      await env.STATE.put(`flag:${item.client_id}`, JSON.stringify({
        at: new Date().toISOString(), reason: "agent says not their client", client_id: item.client_id, client_name: name,
        sisu_agent_id: item.agent_id, agent_first_name: item.agent_first_name, phone_last4: phone.slice(-4), agent_reply: clean,
      }), { expirationTtl: LOG_TTL_SECONDS });
    }
    return settle({ action: "flagged_not_mine", client_id: item.client_id, parsed, reply: `Thanks, I'll flag ${name} for the team to check who that appointment belongs to.` }, removeThis);
  }

  // The agent asked us something: answer from what we know, stay on this client.
  if (parsed.outcome === "question") {
    const answer = parsed.answer || `All I have is that the appt with ${name}${item.appt_set ? ` was set on ${shortDate(item.appt_set)}` : ""}. How did it go?`;
    if (!dryRun) await makeActive(env, phone, item.client_id, { last_touch: touch, history: withHistory(answer) });
    return finish({ action: "answered", client_id: item.client_id, parsed, reply: answer });
  }

  // Anything ambiguous: ask, change nothing in SISU.
  const minConf = dayGiven ? 0.6 : Number(env.MIN_CONFIDENCE || 0.75);
  if (parsed.outcome === "unclear" || parsed.other_client_mentioned || Number(parsed.confidence || 0) < minConf) {
    return clarify(parsed.clarifying_question || defaultAsk);
  }

  // Write "met" (and "signed") to SISU, confirm, and chain the next appointment.
  const recordMet = async (metDate) => {
    const updates = { appt_dt: metDate };
    if (parsed.signed === true) updates.signed_dt = parsed.signed_date || metDate;

    const sisuResult = effectiveDryRun
      ? { dry_run: true, would_write: updates, reason: allowed ? "dry_run requested" : "client not in ALLOWED_CLIENT_IDS (test mode)" }
      : await updateSisuClient(env, item.client_id, updates);

    if (sisuResult.error) {
      return finish({ action: "sisu_error", client_id: item.client_id, parsed, sisu: sisuResult, reply: `Thanks! Got it for ${name}, but SISU didn't accept the update. The team will fix it.` });
    }
    const agreement = agreementLabel(parsed, item);
    const label = (field) => (field === "appt_dt" ? "Appt met" : `${agreement} signed`);
    // In a dry run, report what would be written.
    const written = sisuResult.dry_run ? updates : sisuResult.written || {};
    const skipped = sisuResult.skipped || {};
    const done = Object.entries(written).map(([f, v]) => `${label(f)} ${shortDate(v)} ✅`);
    const kept = Object.entries(skipped).map(([f, v]) => `${label(f)} ${shortDate(isoDate(v))}`);
    const nextNote = parsed.next_step ? ` Noted: ${parsed.next_step}.` : "";
    let reply;
    if (done.length && kept.length) reply = `Got it, SISU updated for ${name}: ${done.join(", ")}. Already in SISU, left as is: ${kept.join(", ")}.${nextNote}`;
    else if (done.length) reply = `Got it, SISU updated for ${name}: ${done.join(", ")}.${nextNote}`;
    else reply = `Thanks! SISU already had ${name}'s dates (${kept.join(", ")}), so I left them as is. If those are wrong, let the team know.${nextNote}`;
    const action = done.length ? "updated" : "already_set";

    // They met but didn't say whether anything was signed ("went well" isn't "signed"): ask once,
    // staying on this client, unless SISU already has a Signed Date.
    if (parsed.signed !== true && parsed.signed !== false && !sisuResult.has_signed) {
      // Sellers: "got the listing" often means the agreement still has to go out for signature.
      const ask = isSeller(item)
        ? `${reply} Did they sign the listing agreement at the appointment, or is it being sent out to sign?`
        : `${reply} Did they sign the ${agreementOf(item)}? Reply "yes" or "not yet."`;
      if (!dryRun) await makeActive(env, phone, item.client_id, { stage: "ask_signed", met_date: metDate, known_met: true, followups: 0, last_touch: touch, history: withHistory(ask) });
      return finish({ action: `${action}_asking_signed`, client_id: item.client_id, parsed, sisu: sisuResult, reply: ask });
    }
    // Met and clearly not signed yet ("not ready", "sending the BBA"): follow up on signing daily.
    if (parsed.signed === false && !sisuResult.has_signed) {
      // Listing agreement going out: Melanie tracks the signature from here, so we're done.
      if (listingGoingOut(item, clean, parsed)) {
        return settle({ action: `${action}_sent_out`, client_id: item.client_id, parsed, sisu: sisuResult, reply: `${reply} Thanks! ${MET_FORM_REMINDER}` }, removeThis);
      }
      return signFollowUp({ action: `${action}_not_signed`, client_id: item.client_id, parsed, sisu: sisuResult, reply: `${reply} I'll check back tomorrow on signing.` }, metDate);
    }
    return settle({ action, client_id: item.client_id, parsed, sisu: sisuResult, reply }, removeThis);
  };


  if (parsed.outcome === "rescheduled") {
    if (!parsed.reschedule_date) return clarify(parsed.clarifying_question || `Got it. What day is the new appt with ${name}?`);
    // A "reschedule" to a day that has already passed: if they told us they met, they met that day
    // ("we moved it to sunday" after "met"); otherwise ask whether it happened.
    if (parsed.reschedule_date <= today.date) {
      if (item.known_met || /\bmet\b|\bmeet\b|\bsigned\b/i.test(agentWords)) {
        parsed.outcome = "met"; parsed.appt_met_date = parsed.reschedule_date; parsed.reschedule_date = null;
      } else {
        return clarify(`Did you end up meeting with ${name} on ${shortDate(parsed.reschedule_date)}?`);
      }
    }
  }

  if (parsed.outcome === "met") {
    const metDate = parsed.appt_met_date || (knownDate ? item.appt_date : null);
    // We know they met; the only thing missing is the day, so ask exactly that (offering the
    // scheduled day when we have one, so "yes" is enough if it's right).
    if (!metDate) {
      return clarify(hasApptDate
        ? `Great! What day did you meet with ${name}? It was scheduled for ${shortDate(item.appt_date)}; reply "yes" if that's right, or the actual day.`
        : `Great! What day did you meet with ${name}? Your best guess is fine.`);
    }
    return recordMet(metDate);
  }

  if (parsed.outcome === "rescheduled") {
    return settle({ action: "rescheduled", client_id: item.client_id, parsed, reply: `Got it, ${name} moved to ${shortDate(parsed.reschedule_date)}. I'll check back after that appt.` }, patchThis({
      stage: null, appt_date: parsed.reschedule_date, appt_label: `on ${shortDate(parsed.reschedule_date)}`,
      send_after: eveningOf(env, parsed.reschedule_date).toISOString(), sent_count: 0, last_sent_at: null, last_reply: null, active: false,
      history: [], followups: 0,
    }));
  }

  // No-show or cancelled: follow up weekly until it's rescheduled or the lead is lost.
  if (parsed.outcome === "no_show" || parsed.outcome === "cancelled") {
    if (LOST_RE.test(clean)) {
      return settle({ action: "lost", client_id: item.client_id, parsed, reply: `Thanks, noted. I'll stop asking about ${name}. Please mark them as lost in SISU.` }, removeThis);
    }
    const what = parsed.outcome === "no_show" ? "a no-show" : "cancelled";
    return reschedFollowUp({ action: parsed.outcome, client_id: item.client_id, parsed, reply: `Thanks, noted ${name} as ${what}. I'll check in weekly to see if it gets rescheduled. Reply with the new date anytime, or "lost" if they're no longer working with you.` });
  }

  return clarify(defaultAsk);
}

// The one open client whose first or last name appears as a whole word in the reply, if exactly one does.
function pickByName(pending, text) {
  const words = new Set(text.toLowerCase().split(/[^a-z']+/).filter(Boolean));
  const hits = pending.filter((p) =>
    String(p.client_name).toLowerCase().split(/[^a-z']+/).some((t) => t.length > 2 && words.has(t))
  );
  return hits.length === 1 ? hits[0] : null;
}

// True when the text names a day or date ("tuesday", "today", "yesterday", "11/24", "Nov 24", "the 24th").
function mentionsDay(text) {
  return /\b(mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(day)?\b|\b(today|tonight|yesterday|last night)\b|\bthis (morning|afternoon|evening)\b|\b\d{1,2}[\/-]\d{1,2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(st|nd|rd|th)\b/i.test(String(text));
}

// iPhone/Android reactions arrive as text with a copy of our message ('👍 to “…”', 'Liked “…”').
// Keep the reaction, drop the quoted copy.
function cleanReaction(text) {
  const t = String(text).trim();
  let m = /^([\s\S]{1,24}?)\s+to\s+[“"][\s\S]*[”"]$/.exec(t);
  if (m) return `${m[1].trim()} (a reaction to our last text)`;
  m = /^(Liked|Loved|Laughed at|Emphasized|Questioned|Disliked)\s+[“"][\s\S]*[”"]$/i.exec(t);
  if (m) return `${m[1]} (a reaction to our last text)`;
  return t;
}

// Makes one check-in the agent's active one (and only that one), applying an optional patch to it.
async function makeActive(env, phone, clientId, patch = {}) {
  const items = (await getPending(env, phone)).map((p) => ({ ...p, active: p.client_id === String(clientId), ...(p.client_id === String(clientId) ? patch : {}) }));
  await putPending(env, phone, items);
}

function isTestMode(env) {
  return !String(env.ALLOWED_CLIENT_IDS || "").split(",").map((s) => s.trim()).includes("*");
}

function clientAllowed(env, clientId) {
  const list = String(env.ALLOWED_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes("*") || list.includes(String(clientId));
}

// ================================================================ Grok

async function readReplyWithGrok(env, { today, client, appt_set, appt_date, appt_type, lead_source, history = [], reply }) {
  let user = `today: ${today.date} (${today.weekday})\nclient: ${client}\nappt_set: ${appt_set}\nappt_date: ${appt_date}`;
  if (appt_type) user += `\nappt_type: ${appt_type}`;
  if (lead_source) user += `\nlead_source: ${lead_source}`;
  if (history.length) user += `\nconversation:\n${history.map((h) => `${h.w === "us" ? "US" : "AGENT"}: ${h.t}`).join("\n")}`;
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
    if (Object.keys(write).length === 0) return { written: {}, skipped, has_signed: Boolean(current.signed_dt) };
    await sisu(env, `/v1/client/edit-client/${encodeURIComponent(clientId)}`, {
      method: "PUT",
      body: JSON.stringify({ first_name: current.first_name, last_name: current.last_name, type_id: current.type_id, ...write }),
    });
    const after = await getSisuClient(env, clientId);
    return { written: write, skipped, verified: Object.keys(write).every((f) => Boolean(after[f])), has_signed: Boolean(after.signed_dt) };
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
  // to_test_phone: send to the TEST_PHONE secret (Ben's cell) without typing the number.
  let phone = body.to_test_phone === true ? normalizePhone(env.TEST_PHONE) : normalizePhone(body.agent_phone);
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
    appt_set: client.appt_set_dt ? isoDate(client.appt_set_dt) : "",
    appt_type: body.appt_type || "", lead_source: client.lead_type || "", client_type: client.type_id || "",
    appt_date: apptDate,
    appt_label: apptDate !== "unknown" ? `on ${shortDate(apptDate)}` : client.appt_set_dt ? `(set ${shortDate(isoDate(client.appt_set_dt))})` : "",
    send_after: new Date().toISOString(), sent_count: 0, last_sent_at: null, last_reply: null,
    created: new Date().toISOString(), source: "admin",
  };

  let sent = false;
  let sendError = null;
  const pending = (await getPending(env, phone)).filter((p) => p.client_id !== record.client_id);
  if (body.queue === true) {
    // Queued behind the agent's active check-in: asked later, one at a time.
    record.active = false;
  } else {
    const msg = checkinMessage(1, record, pending.length + 1, todayInfo(env).date);
    if (body.send === true) {
      try { await sendSms(env, phone, await withOptOutNotice(env, phone, msg)); sent = true; } catch (err) { sendError = String(err); }
    }
    record.history = [{ w: "us", t: msg }];
    record.followups = 0;
    // Treat as already asked either way; daily reminders start tomorrow evening.
    for (const p of pending) p.active = false;
    record.active = true;
    record.sent_count = 1;
    record.last_sent_at = new Date().toISOString();
    record.send_after = eveningOf(env, addDays(todayInfo(env).date, 1)).toISOString();
  }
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
  const phone = body.to_test_phone === true ? normalizePhone(env.TEST_PHONE) : normalizePhone(body.phone);
  if (!phone) return json({ error: "phone required" }, 400);
  await putPending(env, phone, []);
  return json({ ok: true });
}

async function adminRunSchedule(request, env) {
  const body = await request.json().catch(() => ({}));
  return json(await runSchedule(env, { forceScan: body.force_scan === true, ignoreHours: body.ignore_hours === true }));
}

async function adminPending(env) {
  const out = [];
  for (const phone of await listPendingPhones(env)) {
    const items = await getPending(env, phone);
    out.push({ phone_last4: phone.slice(-4), items: items.map((i) => ({ client_id: i.client_id, client_name: i.client_name, stage: i.stage || "outcome", active: Boolean(i.active), appt_label: i.appt_label, sent_count: i.sent_count, send_after: i.send_after, send_error: i.send_error })) });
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

// Appointments an agent said aren't theirs, for the admins to reassign in SISU.
async function adminFlags(env) {
  const list = await env.STATE.list({ prefix: "flag:" });
  const out = [];
  for (const k of list.keys) out.push(JSON.parse((await env.STATE.get(k.name)) || "{}"));
  return json(out);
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

// ================================================================ State
// Check-in queues live in D1 (one row per agent phone), which always returns the latest write.
// KV could serve a copy up to ~60s old, so a quick second reply acted on the previous state.
// Everything else (caches, reports, opt-out notices) stays in KV.

let pendingTableReady = false;
async function pendingTable(env) {
  if (pendingTableReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS pending (phone TEXT PRIMARY KEY, items TEXT NOT NULL, updated TEXT)").run();
  pendingTableReady = true;
}

async function getPending(env, phone) {
  await pendingTable(env);
  const row = await env.DB.prepare("SELECT items FROM pending WHERE phone = ?").bind(phone).first();
  return row ? JSON.parse(row.items) : [];
}

// Phones with an open queue (replaces listing KV "pending:" keys).
async function listPendingPhones(env) {
  await pendingTable(env);
  const { results } = await env.DB.prepare("SELECT phone FROM pending ORDER BY phone").all();
  return results.map((r) => r.phone);
}

async function putPending(env, phone, items) {
  await pendingTable(env);
  if (items.length === 0) await env.DB.prepare("DELETE FROM pending WHERE phone = ?").bind(phone).run();
  else await env.DB.prepare("INSERT INTO pending (phone, items, updated) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET items = excluded.items, updated = excluded.updated")
    .bind(phone, JSON.stringify(items), new Date().toISOString()).run();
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
