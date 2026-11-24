# Grok Appointment Check-ins — Admin Runbook

Matt Smith Real Estate Group · built November 2026

This system texts agents to find out how their appointments went and updates SISU for them.
It runs by itself on Cloudflare. **No one needs to keep a computer or a chat open.**

---

## 1. What it does

1. **Every hour (8 AM–8 PM Central)** it looks in SISU for clients whose
   *1st Time Appt Set* is in the last 60 days and *1st Time Appt Met* is still blank.
2. **At 6 PM Central** it texts the assigned agent from **(573) 524-8715**:
   > Matt Smith Real Estate Group: Hi Lance, how did your appt with Susan Steg (set 11/20) go? Reply with the outcome and day…
3. **Every evening after that** it sends one reminder until the agent replies.
4. **When the agent replies**, Grok reads the text and the system fills in SISU:
   *1st Time Appt Met* and, if they signed, *Signed Date*. The agent gets a confirmation text.
   - Unclear reply → it asks a short follow-up question and changes nothing.
   - "No show", "cancelled" → noted, no SISU change, reminders stop.
   - "Rescheduled to Friday" → it waits and asks again Friday evening.
   - It **never overwrites** a date that's already in SISU.
5. If someone marks the appointment met in SISU by hand (or archives the client), the reminders stop on their own.

Only agents marked **Consent = Y** on the **Texting Roster** sheet ever get texts, and only at the
personal cell on that sheet (never their FUB number).

---

## 2. The pieces and who owns them

| Piece | What it's for | Where | Login |
|---|---|---|---|
| **Cloudflare** — Worker `grok-replies` | Runs everything (watcher, reply handler, storage) | dash.cloudflare.com → Workers & Pages → `grok-replies` | Susan's account (add admins as members — see §8) |
| **Twilio** | Sends/receives the texts. Number (573) 524-8715 | 1console.twilio.com | Matt's account |
| **xAI / Grok API** | Reads agent replies | console.x.ai — key "Agent Appointment Replys" | Team xAI account |
| **SISU API** | Reads appointments, writes met/signed dates | my.sisu.co/admin/api-credentials | SISU admin |
| **Texting Roster** (Google Sheet) | Agent personal cells + consent | Google Drive | Admins |

Web address of the system: `https://grok-replies.msreg-agents.workers.dev`

---

## 3. Everyday admin tasks

### Add a new agent
1. Read them the verbal consent script (§7) and get a clear **yes**.
2. Open the **Texting Roster** sheet and add a row: Name, Email (their @mattsmithrealestategroup.com
   address — must match SISU), Personal Cell (not their FUB number), Consent = **Y**, Consent Date, Collected By.
3. That's it. The system re-reads the sheet every hour; they're included from the next scan.

The system also lists **SISU agents who aren't on the sheet yet** (see §5 "Roster report"), so new hires don't get missed.

### Remove an agent / stop texting someone
- Change their **Consent** to **N** (or delete the row). Takes effect within the hour.
- If an agent texts **STOP**, Twilio blocks all texts to them automatically. They can text **START** to rejoin.

### An agent says they didn't get a text
Check, in order: their row on the sheet (Consent = Y? right personal cell?) → did they text STOP? →
the activity log (§5). Twilio error **21610** = they opted out; **30034** = campaign not approved yet;
**30007** = carrier filtered the message.

---

## 4. On / off switches

In Cloudflare: **Workers & Pages → grok-replies → Settings → Variables and Secrets**.

| Variable | Values | Meaning |
|---|---|---|
| `WATCHER_MODE` | `off` / `dry` / `live` | `off` = nothing runs. `dry` = scans and reports only, no texts. `live` = texts agents. |
| `ALLOWED_CLIENT_IDS` | `*` or a list of SISU client IDs | `*` = everyone. Anything else = **test mode**: only those clients, and texts go only to the `TEST_PHONE` secret. |
| `EVENING_HOUR` | `18` | Hour (Central) texts start each evening. |
| `CHECKIN_MAX_AGE_DAYS` | `60` | How far back to look for appointments set but not met. |
| `MIN_CONFIDENCE` | `0.75` | Below this, the system asks a follow-up instead of updating SISU. |

**Emergency stop:** set `WATCHER_MODE` to `off`. Replies already in progress still get processed.

> If you change a variable in the dashboard, also change it in `reply-handler/wrangler.jsonc`,
> otherwise the next code deploy puts the old value back.

---

## 5. Checking on it

All of these need the **admin token** (password manager: "Grok check-ins admin token").
From PowerShell on any Windows PC (replace `TOKEN`):

```powershell
$h = @{ Authorization = "Bearer TOKEN" }; $b = "https://grok-replies.msreg-agents.workers.dev"
Invoke-RestMethod "$b/health?deep=1" -Headers $h          # everything connected?
Invoke-RestMethod "$b/admin/scan-report" -Headers $h      # appointments needing an outcome, by agent
Invoke-RestMethod "$b/admin/roster-report" -Headers $h    # who's consented, who's missing from the sheet
Invoke-RestMethod "$b/admin/pending" -Headers $h          # open check-ins (last 4 of phone only)
Invoke-RestMethod "$b/admin/log" -Headers $h              # last 25 events (texts, replies, SISU updates)
```

On a Mac, use Terminal: `curl -H "Authorization: Bearer TOKEN" https://grok-replies.msreg-agents.workers.dev/admin/log`

Live logs: Cloudflare → grok-replies → **Logs**.

---

## 6. Going live (one-time)

1. Twilio campaign **approved** (Twilio → Messaging → Regulatory Compliance → Campaigns).
2. Test: in SISU, give the test client *Susan Steg* an Appt Set date and clear Appt Met / Signed.
   Set `WATCHER_MODE` = `live` (still test mode). At 6 PM the test phone gets the first text; reply and confirm SISU updates.
3. Confirm the Texting Roster consent is real (each agent actually said yes).
4. Set `ALLOWED_CLIENT_IDS` = `*`. The first evening, every open appointment in the last 60 days gets a text.

---

## 7. Compliance (don't skip)

- **Verbal consent script** (read to each agent, log the yes on the sheet):
  > "Matt Smith Real Estate Group sends appointment check-in texts to our agents, up to 1 msg per day per
  > appointment until you reply with the outcome. Msg & data rates may apply. Reply HELP for help, STOP to
  > opt out. Terms & Privacy: https://msreginternal.com/privacy-policy. Do you agree to receive these texts at [mobile]?"
- Privacy/terms page: https://msreginternal.com/privacy-policy — must stay online and keep its SMS section.
- Never text anyone not marked Consent = Y. Never change message content to marketing.

---

## 8. Handoff checklist

**Put in the team password manager** (names only here — never in docs or chat):
- Grok check-ins admin token (currently on Ben's PC as `GROK_REPLIES_ADMIN_TOKEN`)
- SISU API key · xAI API key · Twilio Account SID + Auth Token · Google service-account key (if used)

**Give admins access:**
- Cloudflare: Manage Account → Members → invite admin emails (role: Administrator or Workers Admin).
- Twilio: Admin → Users → invite.
- Code: push this folder to a company GitHub repository (see §9).

---

## 9. Changing the code

Everything is in this folder:

| File | What |
|---|---|
| `reply-handler/src/index.js` | The whole system (watcher, reply handler, admin endpoints) |
| `reply-handler/src/prompt.js` | Grok's rules for reading replies (copy of `reply-reader-prompt.txt`) |
| `reply-handler/wrangler.jsonc` | Settings (§4) and Cloudflare bindings |
| `reply-reader-prompt.txt` + `reply-tests.json` + `run-reply-tests.ps1` | Grok's rules and 28 test replies — rerun after any prompt change |
| `upload-agent-phones.ps1` | Manual phone-book upload (fallback if the Google Sheet isn't set up) |
| `texting-roster-seed.csv` | Starter rows for the Texting Roster sheet (**contains phone numbers — not in git**) |

To deploy a change (needs Node.js and a Cloudflare login):
```powershell
cd reply-handler
npx.cmd wrangler login      # once per computer
npx.cmd wrangler deploy
```
Grok (or any AI assistant) can help edit `index.js` — paste the file and describe the change. Always rerun
`run-reply-tests.ps1` after editing the prompt, and test in `dry` mode first.

Admin endpoints for testing: `POST /admin/start` (create a check-in), `POST /admin/simulate` (fake a reply,
dry run by default), `POST /admin/run-schedule`, `POST /admin/sync-roster`.
