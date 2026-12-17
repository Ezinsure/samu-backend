# SAMU — Manual test guide (Admin, TC, Irembo, Agent)

Use this after the recent client-gap work (forms, privacy, training/attendance, portal accounts, performance report, signed visit confirm).

**Note:** In SAMU, “meetings / trainings” are **Training sessions** under **Training** (`/training`). There is no separate Meetings menu.

---

## 0. Before you start

### Accounts you need

| # | Role | What you need |
| --- | --- | --- |
| A | Admin | Full access |
| B | Territory Coordinator (TC) | Assigned agents in a territory |
| C | Irembo Partner | Partner portal |
| D | Agent (portal) | Linked to a **Certified** network agent with a real email |

Optional: Operations Manager (same partner-facing checks as Admin for most of this guide).

### Environment

1. Frontend and API running against the same DB.
2. Email: either Resend configured, or leave it unset and **watch the API console** for logged emails (confirm links, invites).
3. Browser: use two profiles or incognito so you can switch roles quickly.
4. Have at least:
   - 2–3 Certified agents with emails (for portal + attendance)
   - 1 Candidate / InTraining agent (to prove portal create is blocked)
   - TC assigned to those agents

### Pass / fail

- Mark each checkbox as you go.
- If something fails, note role, URL, and exact error toast/API message.

---

## Part A — Admin foundations

### A1. Sign in as Admin

- [ ] Land on dashboard / home without permission errors.
- [ ] Nav shows Agents, Visits, Training, Broadcasts, Users (as expected for Admin).

### A2. Create or certify an agent + portal account

1. Go to **Agents** → open a Certified agent **with email** and **no portal login**, or create one and set status to Certified.
2. On agent detail, click **Create portal account** (or from the list: **Needs portal account** → **Create**).
- [ ] Toast: account created (invite sent / logged / not configured).
- [ ] Detail shows portal email + status.
3. Try the same on a **non-Certified** agent.
- [ ] UI blocks or API refuses (“certify first”).
4. Try Certified **without email**.
- [ ] UI asks to add email first.
5. Filter **Portal login = Needs portal account**, select several ready rows → **Create N accounts**.
- [ ] Bulk summary: created / skipped / failed makes sense.

### A3. Open agent performance tabs (staff view)

1. Open any agent → tabs **Overview / Services / Performance / Training / Evaluations / Visit history**.
- [ ] Performance: visit counts, confirmation rate (no GPS).
- [ ] Training: attendance rate + session history.
- [ ] Evaluations: scores / pending note if no portal.

---

## Part B — Territory Coordinator (TC)

### B1. Sign in as TC

- [ ] Agents list is scoped to **your** agents only.
- [ ] You can create agents / capture visits (as your role allows).
- [ ] You **cannot** create evaluation campaigns or visit-form templates (Irembo/Admin territory).

### B2. Capture a field visit (feeds confirm email)

1. Start visit capture for a Certified agent who has email (and ideally a portal account).
2. Complete published visit-form tabs if prompted.
3. Submit the visit.
- [ ] Visit appears under **Visits**.
- [ ] Confirmation status starts as **Awaiting response** (or **Email failed** if no email).
- [ ] API console / inbox shows confirmation email with a **Review visit** link (`/visit-confirm/...`), not only “sign in”.

### B3. Visit detail — confirmation & resend

1. Open the visit.
- [ ] Agent confirmation card explains signed link + portal backup.
2. If status is email failed: fix agent email → **Resend confirmation email**.
- [ ] Outcome toast (sent / logged / no_email / failed).
- [ ] Status returns to awaiting when send succeeds.

### B4. Training session (meeting) as TC

1. Go to **Training** → **Create training link**.
2. Enter title + date → create.
- [ ] Session appears in the list with attendance rate placeholders.
- [ ] Attendance link copies (if shown).
3. Open the session.
- [ ] You can open/close the check-in link and rotate the link (as creator/Admin).
- [ ] Attended / missing lists load.
- [ ] CSV export downloads.
4. Create a second session as another TC (if available).
- [ ] You manage **only sessions you created**; Admin can manage all.

### B5. TC cannot do Irembo-only writes

- [ ] `/irembo/evaluations` denied or empty of create power.
- [ ] `/irembo/visit-forms` not writable for TC.

---

## Part C — Irembo Partner

### C1. Sign in as Irembo

- [ ] Home is **Irembo portal** (`/irembo`) with **Performance report** + shortcuts.
- [ ] Nav: Overview, Agents, Visits, Broadcasts, Evaluations, Training, Movements, Visit forms.

### C2. Visit form builder

1. **Visit forms** → create/edit tabs and questions.
2. For each question: set **required** on/off.
3. Multiple choice: add long sample answers; mark **correct** answer(s) for single/multi.
4. Publish.
- [ ] Published version is what TC sees on next visit capture.

### C3. Evaluation campaign

1. **Evaluations** → **New evaluation**.
2. Build tabs with:
   - single select (one correct)
   - multi select (several correct)
   - free text
   - mix of required / optional
3. Save draft → edit again → **Publish**.
- [ ] Status becomes open; Admin notify email logged/sent.
4. After an agent submits (Part D): open results.
- [ ] Scores, free text, question correct-rates.
- [ ] CSV export works.
- [ ] Participant pagination works if many rows.
5. **Duplicate** an evaluation → new draft copy.
6. **Close** a published one when done.

### C4. Performance report

1. `/irembo` → Performance report.
- [ ] KPIs: agents in view, visits, attendance avg, evaluation avg.
- [ ] Default filter Certified (or change status).
- [ ] Filters: province/district/TC/visit date window/sort.
- [ ] Row links to agent profile.
- [ ] **Export CSV** downloads.
2. Open an agent.
- [ ] Performance / Training / Evaluations tabs visible.
- [ ] **No GPS, validation, distance** anywhere on agent or visit pages.
3. **Agents** → export network CSV.
- [ ] No GPS columns.

### C5. Training (read-only)

1. **Training** list and a session detail.
- [ ] You see attendance rates / missing agents.
- [ ] You **cannot** create session, open/close link, or delete.
- [ ] CSV export (if allowed) works; check-in token is hidden/redacted for readers.

### C6. Broadcasts (optional)

1. Create a broadcast aimed at agents about a new evaluation (SAMU link or external Google URL).
- [ ] Campaign queues; deliveries list/CSV available.

### C7. Movements

1. **Movements** → filter dates/district → export CSV.
- [ ] No sensitive GPS proof beyond what partner reporting allows.

---

## Part D — Agent portal

### D1. Sign in as Agent

- [ ] Home is **Agent portal** (`/agent`), not HO dashboard.
- [ ] Nav: Agent portal, Evaluations, My visits, My attendance, Work location.

### D2. Training check-in (meeting attendance)

1. While signed in as agent, open the TC check-in URL (`/training/attend/[token]`).
- [ ] Session title/date shown.
- [ ] **Check in** succeeds once.
- [ ] Second check-in is already recorded / blocked cleanly.
2. Open **My attendance**.
- [ ] Attendance rate, attended, missed.
- [ ] Session list shows attended / missed / open / upcoming.
3. Back on portal home, training preview links to **My attendance**.

### D3. Evaluation

1. **Evaluations** → open campaign → submit answers.
- [ ] Required questions enforced.
- [ ] Multi-correct graded on Irembo results after submit.
2. Re-open: cannot double-submit (or shows already submitted).

### D4. Visit confirm — portal path

1. **My visits** → awaiting section.
- [ ] Pending / email-failed visits show Confirm / Dispute + optional note.
2. Confirm one visit.
- [ ] Status becomes Confirmed on agent list and on TC visit detail.
3. Dispute another with a note.
- [ ] Status Disputed; note visible to staff (challenges / audit).

### D5. Visit confirm — signed email link (no login)

1. Copy the **Review visit** link from the email/API log.
2. Open it in a **logged-out** browser.
- [ ] Page loads without login (`/visit-confirm/...`).
- [ ] Shows purpose, time, activities, TC name (no GPS).
- [ ] Confirm or Dispute works.
- [ ] Done state: thank-you / already answered.
3. Open an expired/garbage token.
- [ ] Clear error: invalid or expired.

### D6. Location move (smoke)

1. **Work location** → request a move.
- [ ] Request appears for Admin/destination TC approval path (existing flow).

---

## Part E — Cross-role attendance story (end-to-end)

Do this as one continuous story:

1. **Admin/TC:** Create training session “Test meeting — [date]”, open link.
2. **Agent A:** Check in via link.
3. **Agent B:** Do **not** check in.
4. **TC:** Session detail.
- [ ] A in attended; B in missing (if B is non-Inactive expected agent).
- [ ] Attendance rate = attended / expected.
5. **Agent A:** My attendance shows attended for that session.
6. **Irembo:** Training session view matches rates (read-only).
7. **Admin:** Agent A profile → Training tab matches My attendance.
8. Close the link as TC.
- [ ] Further check-ins fail or show closed.
9. Rotate link as TC.
- [ ] Old token stops working; new token works.

---

## Part F — Privacy & permissions matrix (quick)

| Action | Admin | TC | Irembo | Agent |
| --- | --- | --- | --- | --- |
| Create visit form / evaluation | Yes | No | Yes | No |
| Capture visit | Yes | Yes (own) | No | No |
| Confirm visit (portal) | No | No | No | Yes (own) |
| Confirm visit (signed link) | — | — | — | Yes (token) |
| Create training session | Yes | Yes (own) | No | No |
| View training reports | Yes | Yes (scoped) | Yes (read-only) | Own attendance only |
| Create portal account | Yes (+Ops) | No | No | No |
| See GPS on visits/agents | Yes | Yes (own) | **No** | Own context only |
| Performance report `/irembo` | Yes | API scoped | Yes | No |

Spot-check the bold cells.

---

## Part G — Regression smoke (10 minutes)

- [ ] Irembo cannot open `/users`, `/settings`, `/fraud` (or gets denied).
- [ ] Agent cannot open `/agents` or `/irembo`.
- [ ] TC cannot publish evaluations.
- [ ] Visit confirm still works after resend.
- [ ] Evaluation list pagination (if >20 campaigns).
- [ ] Training list pagination (if >50 sessions).

---

## Automated check (optional)

```bash
cd backend
npx vitest run
```

Expect suites for RBAC, privacy, grading, attendance, visit-confirm tokens/helpers.

---

## If email is not configured

Treat API console log lines as the “inbox”:

- Portal invite links  
- Visit confirm URLs (`/visit-confirm/...`)  
- Evaluation published notices  

Provider unset → visit stays **Awaiting response** (logged), not necessarily Email failed. Provider **throws** or missing agent email → **Email failed — still open**; agent can still answer in **My visits**.
