# SAMU — Irembo & agent end-to-end test path

Manual walkthrough after Phases 1–6 (forms, privacy, training, attendance, performance report, signed visit confirm). Use staging with email either configured (Resend) or logged to the API console.

## Roles to prepare

| Account | Role |
| --- | --- |
| Partner | `IREMBO_PARTNER` |
| Admin or Ops | `ADMIN` / `OPERATIONS_MANAGER` |
| Territory coordinator | `TERRITORY_COORDINATOR` |
| Certified agent with email | `AGENT` portal linked to a Certified network agent |

## 1. Visit form (Irembo)

1. Sign in as Irembo → **Visit forms**.
2. Create/edit tabs and questions (required toggle, single/multi choice with sample answers and correct key).
3. Publish. Confirm TC visit capture shows the published tabs (no GPS leaked to Irembo on review).

## 2. Evaluation (Irembo)

1. **Evaluations** → New evaluation with multi-correct and free-text questions.
2. Publish → Admin notification email (if provider configured).
3. As agent: **My evaluations** → submit.
4. Back as Irembo: open results, check scores, free text, CSV export, pagination if many submissions.

## 3. Training & attendance

1. As TC/Admin: **Training** → create session, open check-in link.
2. As agent: open link while signed in → check in.
3. TC: session detail → attended / missing / CSV.
4. Agent: **My attendance** → rate and history.
5. Staff: agent profile → **Training** tab matches the agent’s numbers.
6. Irembo: **Training** list is read-only.

## 4. Portal accounts (Admin/Ops)

1. **Agents** → **Needs portal account** (Certified, no login).
2. One-click **Create** or multi-select bulk create; invite email when Resend is set.
3. Confirm only Certified agents with email succeed.

## 5. Performance report (Irembo)

1. **Irembo portal** overview → KPIs and agent table.
2. Filter by status/district/visit window; sort; export CSV.
3. Open an agent → **Performance / Training / Evaluations** tabs (no GPS).

## 6. Visit confirm (signed link)

1. As TC: capture a visit for an agent with email.
2. Agent receives email with **Review visit** link (no login).
3. Open `/visit-confirm/[token]` → Confirm or Dispute (optional note).
4. Confirm status updates on visit detail; portal **My visits** still works as backup.
5. Force a delivery failure (no email) → status **Email failed — still open**; staff **Resend confirmation email** after fixing email.

## 7. Privacy smoke check (Irembo)

On agent detail, visit detail, and location movements: no GPS coordinates, validation labels, or distance columns.

## Automated coverage (backend)

```bash
cd backend && npx vitest run
```

Includes RBAC matrix, privacy redaction, grading, attendance classification, visit-confirm tokens/decision helpers.
