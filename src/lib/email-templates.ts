import type { MailMessage } from "./mailer.js";

/**
 * Shared Solektra / SAMU email system.
 *
 * Design goals (global email standards + reliability):
 * - Table-based layout for Outlook / older clients
 * - Inline CSS only; system fonts; no remote assets
 * - Always ship matching plain-text
 * - Compact HTML for faster delivery and fewer spam heuristics
 */

const BRAND = {
  company: "Solektra",
  product: "SAMU",
  tagline: "Solektra Agent Monitoring Utility",
  navy: "#0b1f33",
  navyMuted: "#16324d",
  accent: "#1d4ed8",
  accentHover: "#1e40af",
  ink: "#0f172a",
  muted: "#475569",
  subtle: "#64748b",
  line: "#e2e8f0",
  canvas: "#f1f5f9",
  surface: "#ffffff",
  warningBg: "#fffbeb",
  warningBorder: "#fde68a",
  warningText: "#92400e",
  footer: "Solektra Rwanda · SAMU",
} as const;

/** Minimal HTML escaping for user-supplied values placed into templates. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type EmailShellInput = {
  /** Hidden preview text in inbox list (keep short). */
  preheader?: string;
  /** Small uppercase label under the brand mark. */
  eyebrow?: string;
  /** Optional title shown in the navy header. */
  headerTitle?: string;
  /** Inner HTML already escaped / trusted fragments. */
  bodyHtml: string;
  /** Extra footer line (plain text; will be escaped). */
  footerNote?: string;
};

function preheaderHtml(text: string | undefined): string {
  if (!text?.trim()) return "";
  const safe = escapeHtml(text.trim());
  // Hidden preheader + spacer so clients do not pull body copy into the preview.
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${safe}${"&nbsp;".repeat(40)}</div>`;
}

export function emailCtaButton(href: string, label: string): string {
  const safeHref = escapeHtml(href);
  const safeLabel = escapeHtml(label);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px">
  <tr>
    <td align="left" bgcolor="${BRAND.accent}" style="border-radius:6px;background:${BRAND.accent}">
      <a href="${safeHref}" style="display:inline-block;padding:12px 22px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;line-height:1.2;color:${BRAND.surface};text-decoration:none;border-radius:6px">${safeLabel}</a>
    </td>
  </tr>
</table>`;
}

export function emailKvTable(
  rows: Array<{ label: string; valueHtml: string }>,
): string {
  const body = rows
    .map(
      (row, index) => `<tr>
      <td style="padding:10px 0;color:${BRAND.muted};width:38%;font-size:14px;line-height:1.4;border-bottom:${index === rows.length - 1 ? "0" : `1px solid ${BRAND.line}`}">${escapeHtml(row.label)}</td>
      <td style="padding:10px 0;color:${BRAND.ink};font-size:14px;line-height:1.4;font-weight:600;border-bottom:${index === rows.length - 1 ? "0" : `1px solid ${BRAND.line}`}">${row.valueHtml}</td>
    </tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 20px">${body}</table>`;
}

export function emailCallout(
  html: string,
  tone: "warning" | "info" = "warning",
): string {
  const bg = tone === "warning" ? BRAND.warningBg : "#eff6ff";
  const border = tone === "warning" ? BRAND.warningBorder : "#bfdbfe";
  const color = tone === "warning" ? BRAND.warningText : "#1e3a8a";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px">
  <tr>
    <td style="background:${bg};border:1px solid ${border};border-radius:6px;padding:12px 14px;color:${color};font-size:14px;line-height:1.5">${html}</td>
  </tr>
</table>`;
}

const EMAIL_TONE = {
  good: "#15803d",
  warn: "#b45309",
  bad: "#b91c1c",
} as const;

function toneForPercent(value: number): keyof typeof EMAIL_TONE {
  if (value >= 70) return "good";
  if (value >= 40) return "warn";
  return "bad";
}

/**
 * Server-only markers for colored metrics in HTML.
 * Survive escapeHtml; never accept free-form HTML from authors.
 */
export function emailStyledPercent(value: number | string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return `{{STYLE:pct:${Math.round(n)}}}`;
}

export function emailStyledFraction(
  met: number | string,
  total: number | string,
): string {
  const a = Number(met);
  const b = Number(total);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return `${met}/${total}`;
  return `{{STYLE:fraction:${Math.round(a)}:${Math.round(b)}}}`;
}

/** Strip compose markup / style markers for the plain-text MIME part. */
export function stripEmailMarkupForText(bodyText: string): string {
  return bodyText
    .replace(/\{\{STYLE:pct:(-?\d+)\}\}/g, "$1%")
    .replace(/\{\{STYLE:fraction:(-?\d+):(-?\d+)\}\}/g, "$1/$2")
    .replace(/\*\*(.+?)\*\*/g, "$1");
}

/**
 * After HTML escaping: allow **bold** and server style markers only.
 */
export function applyEmailInlineMarkup(escapedHtml: string): string {
  return escapedHtml
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\{\{STYLE:pct:(-?\d+)\}\}/g, (_m, raw: string) => {
      const n = Number(raw);
      const color = EMAIL_TONE[toneForPercent(n)];
      return `<span style="color:${color};font-weight:700">${n}%</span>`;
    })
    .replace(
      /\{\{STYLE:fraction:(-?\d+):(-?\d+)\}\}/g,
      (_m, metRaw: string, totalRaw: string) => {
        const met = Number(metRaw);
        const total = Number(totalRaw);
        const pct = total > 0 ? (met / total) * 100 : 0;
        const color = EMAIL_TONE[toneForPercent(pct)];
        return `<span style="color:${color};font-weight:700">${met}/${total}</span>`;
      },
    );
}

/** Convert plain text (blank-line paragraphs) into branded body HTML. */
export function textToEmailBodyHtml(bodyText: string): string {
  const paragraphs = bodyText
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) {
    return `<p style="margin:0;font-size:15px;line-height:1.6;color:${BRAND.ink}">&nbsp;</p>`;
  }
  return paragraphs
    .map((block, index) => {
      const withBreaks = applyEmailInlineMarkup(
        escapeHtml(block).replace(/\n/g, "<br/>"),
      );
      const margin = index === paragraphs.length - 1 ? "0" : "0 0 14px";
      return `<p style="margin:${margin};font-size:15px;line-height:1.6;color:${BRAND.ink}">${withBreaks}</p>`;
    })
    .join("");
}

/**
 * Full HTML document with Solektra/SAMU chrome.
 * Table layout + inline styles for maximum client compatibility.
 */
export function renderEmailShell(input: EmailShellInput): string {
  const eyebrow = escapeHtml(input.eyebrow ?? BRAND.tagline);
  const headerTitle = input.headerTitle
    ? `<div style="font-size:13px;line-height:1.4;color:rgba(255,255,255,0.85);margin-top:6px">${escapeHtml(input.headerTitle)}</div>`
    : "";
  const footerNote = input.footerNote
    ? `<div style="margin-top:8px">${escapeHtml(input.footerNote)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>${escapeHtml(BRAND.product)}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.canvas};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%">
${preheaderHtml(input.preheader)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;background:${BRAND.canvas}">
  <tr>
    <td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;max-width:560px;width:100%">
        <tr>
          <td style="background:${BRAND.navy};padding:22px 24px;border-radius:10px 10px 0 0">
            <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:rgba(255,255,255,0.72)">${escapeHtml(BRAND.company)}</div>
            <div style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:700;line-height:1.2;color:${BRAND.surface};margin-top:4px">${escapeHtml(BRAND.product)}</div>
            <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.4;color:rgba(255,255,255,0.8);margin-top:4px">${eyebrow}</div>
            ${headerTitle}
          </td>
        </tr>
        <tr>
          <td style="background:${BRAND.surface};border:1px solid ${BRAND.line};border-top:0;padding:24px;font-family:Arial,Helvetica,sans-serif;color:${BRAND.ink}">
            ${input.bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="background:${BRAND.navyMuted};border:1px solid ${BRAND.navyMuted};border-top:0;border-radius:0 0 10px 10px;padding:14px 24px;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.5;color:rgba(255,255,255,0.72)">
            <div>${escapeHtml(BRAND.footer)}</div>
            <div style="margin-top:2px">This message was sent by an automated system. Please do not reply unless instructed.</div>
            ${footerNote}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export function brandedMail(input: {
  to: string;
  subject: string;
  text: string;
  bodyHtml: string;
  preheader?: string;
  eyebrow?: string;
  headerTitle?: string;
  footerNote?: string;
}): MailMessage {
  return {
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: renderEmailShell({
      preheader: input.preheader ?? input.subject,
      eyebrow: input.eyebrow,
      headerTitle: input.headerTitle,
      bodyHtml: input.bodyHtml,
      footerNote: input.footerNote,
    }),
  };
}

/** Free-form drafts (broadcasts): plain text + branded HTML twin. */
export function brandedTextEmail(input: {
  to: string;
  subject: string;
  bodyText: string;
  eyebrow?: string;
  headerTitle?: string;
}): MailMessage {
  const plain = stripEmailMarkupForText(input.bodyText.trim());
  const text = `${plain}\n\n— ${BRAND.company} / ${BRAND.product}`;
  return brandedMail({
    to: input.to,
    subject: input.subject,
    text,
    bodyHtml: textToEmailBodyHtml(input.bodyText),
    preheader: input.subject,
    eyebrow: input.eyebrow ?? "Official correspondence",
    headerTitle: input.headerTitle,
  });
}

type LinkEmailInput = {
  to: string;
  name: string;
  link: string;
  /** Human readable validity, e.g. "1 hour". */
  validFor: string;
};

function linkEmail(
  input: LinkEmailInput,
  subject: string,
  intro: string,
  action: string,
  eyebrow: string,
): MailMessage {
  const name = escapeHtml(input.name);
  const link = escapeHtml(input.link);
  const text = [
    `Hello ${input.name},`,
    "",
    intro,
    "",
    `${action}: ${input.link}`,
    "",
    `This link is valid for ${input.validFor} and can be used once. If you did not expect this email you can ignore it.`,
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ].join("\n");

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${name},</p>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6">${escapeHtml(intro)}</p>
${emailCtaButton(input.link, action)}
<p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:${BRAND.muted}">Or paste this link into your browser:<br/><span style="word-break:break-all;color:${BRAND.ink}">${link}</span></p>
<p style="margin:0;font-size:13px;line-height:1.5;color:${BRAND.muted}">This link is valid for ${escapeHtml(input.validFor)} and can be used once. If you did not expect this email you can ignore it.</p>`;

  return brandedMail({
    to: input.to,
    subject,
    text,
    bodyHtml,
    preheader: intro,
    eyebrow,
  });
}

/** Email sent when a user asks to reset a forgotten password. */
export function passwordResetEmail(input: LinkEmailInput): MailMessage {
  return linkEmail(
    input,
    "Reset your SAMU password",
    "We received a request to reset your SAMU password.",
    "Reset password",
    "Account security",
  );
}

/** Email sent when an admin creates an account without setting a password. */
export function accountInviteEmail(input: LinkEmailInput): MailMessage {
  return linkEmail(
    input,
    "Your SAMU account is ready",
    "A SAMU account has been created for you. Set your password to get started.",
    "Set your password",
    "Welcome",
  );
}

type CoaCredentialsEmailInput = {
  to: string;
  name: string;
  email: string;
  temporaryPassword: string;
  loginUrl: string;
};

/**
 * Branded welcome email for bulk-imported COA accounts: login URL + temporary
 * password, with a clear instruction to change the password after first sign-in.
 */
export function coaCredentialsEmail(input: CoaCredentialsEmailInput): MailMessage {
  const name = escapeHtml(input.name);
  const email = escapeHtml(input.email);
  const password = escapeHtml(input.temporaryPassword);
  const loginUrl = escapeHtml(input.loginUrl);

  const text = [
    `Hello ${input.name},`,
    "",
    `Welcome to ${BRAND.product} — ${BRAND.tagline}.`,
    "A Community Opportunity Associate (COA) account has been created for you.",
    "",
    `Sign in at: ${input.loginUrl}`,
    `Email: ${input.email}`,
    `Temporary password: ${input.temporaryPassword}`,
    "",
    "Please change this password as soon as you sign in (Profile → Change password).",
    "If you did not expect this email, contact your Solektra administrator.",
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ].join("\n");

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${name},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6">A <strong>Community Opportunity Associate (COA)</strong> account has been created for you. Use the details below to sign in.</p>
${emailKvTable([
  { label: "Email", valueHtml: email },
  {
    label: "Temporary password",
    valueHtml: `<span style="font-family:Consolas,Monaco,monospace;letter-spacing:0.02em">${password}</span>`,
  },
])}
${emailCtaButton(input.loginUrl, "Sign in to SAMU")}
${emailCallout(
  `<strong>Important:</strong> Change this temporary password as soon as you sign in (Profile → Change password).`,
)}
<p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.subtle}">Or open: <span style="word-break:break-all">${loginUrl}</span><br/>If you did not expect this email, contact your Solektra administrator.</p>`;

  return brandedMail({
    to: input.to,
    subject: "Your SAMU COA account — temporary password inside",
    text,
    bodyHtml,
    preheader: "Your COA account is ready. Temporary password inside.",
    eyebrow: "Account credentials",
  });
}

type StockAssignmentEmailInput = {
  to: string;
  name: string;
  assignedByName: string;
  itemCount: number;
  typeSummary: string;
  note?: string;
  confirmUrl: string;
};

/** Notify a TC/COA that devices were assigned and need confirmation. */
export function stockAssignmentEmail(
  input: StockAssignmentEmailInput,
): MailMessage {
  const name = escapeHtml(input.name);
  const assignedBy = escapeHtml(input.assignedByName);
  const typeSummary = escapeHtml(input.typeSummary);
  const confirmUrl = escapeHtml(input.confirmUrl);
  const count = String(input.itemCount);

  const text = [
    `Hello ${input.name},`,
    "",
    `${input.assignedByName} assigned ${input.itemCount} device(s) to you in SAMU.`,
    `Devices: ${input.typeSummary}`,
    input.note ? `Note: ${input.note}` : null,
    "",
    `Confirm receipt: ${input.confirmUrl}`,
    "",
    "Please accept the devices that arrived, or flag any that are missing or wrong.",
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  const kv = [
    { label: "Devices", valueHtml: typeSummary },
    ...(input.note
      ? [{ label: "Note", valueHtml: escapeHtml(input.note) }]
      : []),
  ];

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${name},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6"><strong>${assignedBy}</strong> assigned <strong>${count}</strong> device(s) to you. Confirm what you received so your stock stays accurate.</p>
${emailKvTable(kv)}
${emailCtaButton(input.confirmUrl, "Review assignment")}
<p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.subtle}">Or open: <span style="word-break:break-all">${confirmUrl}</span><br/>Accept devices that arrived, or flag any that are missing or wrong.</p>`;

  return brandedMail({
    to: input.to,
    subject: `SAMU: ${input.itemCount} device(s) assigned — confirm receipt`,
    text,
    bodyHtml,
    preheader: `${input.assignedByName} assigned ${input.itemCount} device(s) to you.`,
    eyebrow: "Device assignment",
  });
}

export type CoaPerformanceEmailMetric = {
  label: string;
  actual: number;
  target: number;
  percent: number;
  met: boolean;
};

type CoaPerformanceEmailInput = {
  to: string;
  name: string;
  month: string;
  subject: string;
  overallPercent: number;
  metricsMet: number;
  metricsTotal: number;
  metrics: CoaPerformanceEmailMetric[];
  dashboardUrl: string;
  /** e.g. Community Opportunity Associate — used in the greeting copy. */
  roleLabel?: string;
};

/** Personalized monthly imihigo snapshot for one COA. */
export function coaCollectivePerformanceEmail(
  input: CoaPerformanceEmailInput,
): MailMessage {
  const name = escapeHtml(input.name);
  const month = escapeHtml(input.month);
  const roleLabel =
    input.roleLabel?.trim() || "Community Opportunity Associate";
  const dashboardUrl = escapeHtml(input.dashboardUrl);
  const rowsText = input.metrics
    .map(
      (m) =>
        `- ${m.label}: ${m.actual}/${m.target} (${m.percent}%)${m.met ? " ✓" : ""}`,
    )
    .join("\n");
  const rowsHtml = input.metrics
    .map(
      (m) => `<tr>
      <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};font-size:14px;color:${BRAND.ink}">${escapeHtml(m.label)}</td>
      <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};text-align:right;font-variant-numeric:tabular-nums;font-size:14px;color:${BRAND.ink}">${m.actual}/${m.target}</td>
      <td style="padding:10px 0;border-bottom:1px solid ${BRAND.line};text-align:right;font-variant-numeric:tabular-nums;font-size:14px;color:${BRAND.ink}">${m.percent}%</td>
    </tr>`,
    )
    .join("");

  const text = [
    `Hello ${input.name},`,
    "",
    `Here is your ${roleLabel} performance summary for ${input.month}.`,
    `Overall attainment: ${input.overallPercent}%`,
    `Targets met: ${input.metricsMet}/${input.metricsTotal}`,
    "",
    rowsText,
    "",
    `Open your dashboard: ${input.dashboardUrl}`,
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ].join("\n");

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${name},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6">Here is your ${escapeHtml(roleLabel)} performance summary for <strong>${month}</strong>.</p>
${emailKvTable([
  {
    label: "Overall attainment",
    valueHtml: `${input.overallPercent}%`,
  },
  {
    label: "Targets met",
    valueHtml: `${input.metricsMet}/${input.metricsTotal}`,
  },
])}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 20px">
  <thead>
    <tr>
      <th align="left" style="padding:8px 0;border-bottom:2px solid ${BRAND.line};font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:${BRAND.subtle}">Metric</th>
      <th align="right" style="padding:8px 0;border-bottom:2px solid ${BRAND.line};font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:${BRAND.subtle}">Actual</th>
      <th align="right" style="padding:8px 0;border-bottom:2px solid ${BRAND.line};font-size:12px;text-transform:uppercase;letter-spacing:0.04em;color:${BRAND.subtle}">%</th>
    </tr>
  </thead>
  <tbody>${rowsHtml}</tbody>
</table>
${emailCtaButton(input.dashboardUrl, "Open performance")}
<p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.subtle}">Or open: <span style="word-break:break-all">${dashboardUrl}</span></p>`;

  return brandedMail({
    to: input.to,
    subject: input.subject,
    text,
    bodyHtml,
    preheader: `Performance summary for ${input.month}: ${input.overallPercent}% overall.`,
    eyebrow: "Monthly performance",
    headerTitle: input.month,
  });
}

type StockReturnEmailInput = {
  to: string;
  officeName: string;
  holderName: string;
  itemSummary: string;
  reasonCode: string;
  note?: string;
  reviewUrl: string;
  quantityLabel?: string;
};

/** Notify warehouse/office that a return was submitted. */
export function stockReturnSubmittedEmail(
  input: StockReturnEmailInput,
): MailMessage {
  const subject = input.quantityLabel
    ? `SAMU: SIM quantity return from ${input.holderName}`
    : `SAMU: return application from ${input.holderName}`;

  const text = [
    `Hello ${input.officeName},`,
    "",
    input.quantityLabel
      ? `${input.holderName} submitted a quantity return of ${input.quantityLabel}.`
      : `${input.holderName} submitted a return of ${input.itemSummary}.`,
    `Devices: ${input.itemSummary}`,
    `Reason: ${input.reasonCode}`,
    input.note ? `Note: ${input.note}` : null,
    "",
    `Review: ${input.reviewUrl}`,
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${escapeHtml(input.officeName)},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6"><strong>${escapeHtml(input.holderName)}</strong> submitted a return that needs review.</p>
${emailKvTable([
  { label: "Devices", valueHtml: escapeHtml(input.itemSummary) },
  { label: "Reason", valueHtml: escapeHtml(input.reasonCode) },
  ...(input.note
    ? [{ label: "Note", valueHtml: escapeHtml(input.note) }]
    : []),
])}
${emailCtaButton(input.reviewUrl, "Review return")}
<p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.subtle}">Or open: <span style="word-break:break-all">${escapeHtml(input.reviewUrl)}</span></p>`;

  return brandedMail({
    to: input.to,
    subject,
    text,
    bodyHtml,
    preheader: `${input.holderName} submitted a stock return.`,
    eyebrow: "Stock return",
  });
}

type StockDigestEmailInput = {
  to: string;
  adminName: string;
  subject: string;
  textBody: string;
  reportsUrl: string;
  summaryRows: Array<{ label: string; value: string }>;
};

type VisitConfirmationEmailInput = {
  to: string;
  agentName: string;
  tcName: string;
  purpose: string;
  visitedAt: string;
  /** Signed link — works without signing in. */
  confirmUrl: string;
  /** Portal backup when the agent prefers to sign in. */
  portalUrl: string;
};

/** Ask an agent to confirm or dispute a field visit (signed link, no login). */
export function visitConfirmationEmail(
  input: VisitConfirmationEmailInput,
): MailMessage {
  const name = escapeHtml(input.agentName);
  const text = [
    `Hello ${input.agentName},`,
    "",
    `${input.tcName} recorded a field visit (${input.purpose}) on ${input.visitedAt}.`,
    "",
    "Open this link to confirm or dispute the visit — no sign-in required:",
    input.confirmUrl,
    "",
    "You can also sign in to SAMU and respond under My visits:",
    input.portalUrl,
    "",
    `— ${BRAND.company} / ${BRAND.product}`,
  ].join("\n");

  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${name},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6">${escapeHtml(input.tcName)} recorded a field visit (<strong>${escapeHtml(input.purpose)}</strong>) on ${escapeHtml(input.visitedAt)}.</p>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Open the secure link below to <strong>Confirm</strong> or <strong>Dispute</strong> — you do not need to sign in.</p>
${emailCtaButton(input.confirmUrl, "Review visit")}
<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:${BRAND.muted}">Or sign in and open <a href="${escapeHtml(input.portalUrl)}" style="color:${BRAND.accent}">My visits</a> in SAMU.</p>`;

  return brandedMail({
    to: input.to,
    subject: `Please confirm your field visit — ${input.purpose}`,
    text,
    bodyHtml,
    preheader: "Confirm or dispute your recent Solektra field visit",
    eyebrow: "Visit confirmation",
  });
}

/** Admin stock health digest. */
export function stockDigestEmail(input: StockDigestEmailInput): MailMessage {
  const bodyHtml = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hello ${escapeHtml(input.adminName)},</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.6">Here is your latest SAMU stock health digest.</p>
${emailKvTable(
  input.summaryRows.map((row) => ({
    label: row.label,
    valueHtml: escapeHtml(row.value),
  })),
)}
${emailCtaButton(input.reportsUrl, "Open inventory reports")}
<p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND.subtle}">A plain-text summary is also included for archival and offline reading.</p>`;

  return brandedMail({
    to: input.to,
    subject: input.subject,
    text: input.textBody,
    bodyHtml,
    preheader: input.subject,
    eyebrow: "Stock digest",
  });
}
