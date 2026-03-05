/**
 * Template 3: Support Escalation Agent
 * ─────────────────────────────────────
 * Receives support ticket (email/form/webhook) → LLM attempts auto-resolution →
 * if complex, escalates via Slack + creates GitHub issue → tracks SLA timer
 *
 * Integrations: Slack + GitHub + Resend (email)
 * Runtime: Node.js 18+
 */

import Anthropic from "@anthropic-ai/sdk";
import { Resend } from "resend";
import { WebClient as SlackClient } from "@slack/web-api";
import { Octokit } from "@octokit/rest";
import express, { Request, Response } from "express";
import crypto from "node:crypto";

// ── Config ───────────────────────────────────────────────────────────────────
const config = {
  anthropicKey:      process.env.ANTHROPIC_API_KEY!,
  resendKey:         process.env.RESEND_API_KEY!,
  slackToken:        process.env.SLACK_BOT_TOKEN!,
  slackSupportCh:    process.env.SLACK_SUPPORT_CHANNEL  ?? "#support",
  slackEscalateCh:   process.env.SLACK_ESCALATE_CHANNEL ?? "#support-escalations",
  githubToken:       process.env.GITHUB_TOKEN!,
  githubOwner:       process.env.GITHUB_OWNER!,
  githubRepo:        process.env.GITHUB_REPO!,
  fromEmail:         process.env.FROM_EMAIL ?? "support@yourdomain.com",
  slaMinutes:        Number(process.env.SLA_MINUTES ?? 60),   // escalate if no resolution in N min
  port:              Number(process.env.PORT ?? 3003),
};

// ── Types ────────────────────────────────────────────────────────────────────
interface SupportTicket {
  id:           string;
  subject:      string;
  body:         string;
  userEmail:    string;
  userName?:    string;
  plan?:        string;      // "starter" | "pro" | "enterprise"
  receivedAt:   string;      // ISO timestamp
}

interface Triage {
  complexity:   "simple" | "complex" | "critical";
  category:     string;    // e.g. "billing", "bug", "how-to", "integration"
  resolution?:  string;    // auto-resolution if simple
  escalateNote: string;    // brief for human escalation
  githubLabel:  string;    // suggested GitHub label
  priority:     "P1" | "P2" | "P3";
}

// ── Ticket store (in-memory for demo; use DB in prod) ─────────────────────────
const ticketStore = new Map<string, { ticket: SupportTicket; triage: Triage; openedAt: number }>();

// ── LLM: triage + attempt resolution ─────────────────────────────────────────
async function triageTicket(ticket: SupportTicket): Promise<Triage> {
  const ai = new Anthropic({ apiKey: config.anthropicKey });

  const msg = await ai.messages.create({
    model:      "claude-3-5-sonnet-20241022",
    max_tokens: 600,
    messages: [{
      role:    "user",
      content: `You are a support triage AI for a developer platform. Analyze this ticket and return ONLY valid JSON.

Ticket:
Subject: ${ticket.subject}
Body: ${ticket.body}
User plan: ${ticket.plan ?? "unknown"}

Return:
{
  "complexity": "simple" | "complex" | "critical",
  "category": "<billing|bug|how-to|integration|account|other>",
  "resolution": "<if simple: a complete helpful response to send to the user, else null>",
  "escalateNote": "<2-sentence briefing for the human engineer who gets this>",
  "githubLabel": "<bug|question|enhancement|billing|documentation>",
  "priority": "P1" | "P2" | "P3"
}

Rules:
- simple: common how-to, doc pointer, or config question (resolve automatically)
- complex: requires account access, investigation, or code change
- critical: production down, data loss, security issue
- P1: critical or enterprise customer
- P2: complex or pro customer
- P3: simple or starter customer`,
    }],
  });

  return JSON.parse((msg.content[0] as { text: string }).text) as Triage;
}

// ── Resend: auto-resolve email ────────────────────────────────────────────────
async function sendAutoResolution(ticket: SupportTicket, resolution: string): Promise<void> {
  const resend = new Resend(config.resendKey);

  await resend.emails.send({
    from:    `Support <${config.fromEmail}>`,
    to:      ticket.userEmail,
    subject: `Re: ${ticket.subject}`,
    html: `
<p>Hi ${ticket.userName ?? "there"},</p>
<p>${resolution.replace(/\n/g, "<br>")}</p>
<hr>
<p style="color:#888;font-size:12px">
  Ticket ID: ${ticket.id}<br>
  If this didn't resolve your issue, reply to this email and our team will follow up.
</p>`,
  });

  console.log(`[SupportAgent] Auto-resolved ticket ${ticket.id} → ${ticket.userEmail}`);
}

// ── Slack: notify support team ────────────────────────────────────────────────
async function notifySlackSupport(ticket: SupportTicket, triage: Triage): Promise<void> {
  const slack = new SlackClient(config.slackToken);
  const priorityEmoji = { P1: "🔴", P2: "🟡", P3: "🟢" }[triage.priority];
  const channel = triage.priority === "P1" ? config.slackEscalateCh : config.slackSupportCh;

  await slack.chat.postMessage({
    channel,
    text: `${priorityEmoji} Support ticket escalated — ${ticket.subject}`,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${priorityEmoji} *[${triage.priority}] Escalated Ticket — ${triage.category.toUpperCase()}*` },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*From:*\n${ticket.userName ?? ticket.userEmail}` },
          { type: "mrkdwn", text: `*Plan:*\n${ticket.plan?.toUpperCase() ?? "Unknown"}` },
          { type: "mrkdwn", text: `*Subject:*\n${ticket.subject}` },
          { type: "mrkdwn", text: `*Complexity:*\n${triage.complexity.toUpperCase()}` },
        ],
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Briefing for engineer:*\n${triage.escalateNote}` },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*SLA:* ${config.slaMinutes} min response | *Ticket ID:* \`${ticket.id}\`` },
      },
      {
        type: "actions",
        elements: [{
          type: "button",
          text: { type: "plain_text", text: "Mark Resolved" },
          value: ticket.id,
          action_id: "resolve_ticket",
        }],
      },
    ],
  });
}

// ── GitHub: create issue for bugs/critical ────────────────────────────────────
async function createGitHubIssue(ticket: SupportTicket, triage: Triage): Promise<string> {
  const octokit = new Octokit({ auth: config.githubToken });

  const { data } = await octokit.issues.create({
    owner:  config.githubOwner,
    repo:   config.githubRepo,
    title:  `[${triage.priority}] Support: ${ticket.subject}`,
    body: `## Support Ticket Escalation

**Ticket ID:** \`${ticket.id}\`  
**Priority:** ${triage.priority}  
**Category:** ${triage.category}  
**User:** ${ticket.userName ?? "Unknown"} (${ticket.userEmail})  
**Plan:** ${ticket.plan ?? "Unknown"}  
**Received:** ${ticket.receivedAt}  

### Briefing
${triage.escalateNote}

### Original Message
\`\`\`
${ticket.body}
\`\`\`

---
*Auto-created by Support Escalation Agent*`,
    labels:   [triage.githubLabel, triage.priority.toLowerCase(), "support"],
    assignees: [],   // assign to on-call engineer in prod
  });

  console.log(`[SupportAgent] GitHub issue #${data.number} created`);
  return data.html_url;
}

// ── Resend: notify user that ticket is being handled ─────────────────────────
async function sendEscalationAck(ticket: SupportTicket, issueUrl: string): Promise<void> {
  const resend = new Resend(config.resendKey);

  await resend.emails.send({
    from:    `Support <${config.fromEmail}>`,
    to:      ticket.userEmail,
    subject: `Re: ${ticket.subject} — We're on it`,
    html: `
<p>Hi ${ticket.userName ?? "there"},</p>
<p>Thanks for reaching out. Your ticket requires our engineering team's attention
and has been escalated with ${triage_priority(ticket.id)} priority.</p>
<p>Expected response time: within <strong>${config.slaMinutes} minutes</strong>.</p>
<p><strong>Ticket ID:</strong> <code>${ticket.id}</code></p>
<hr>
<p style="color:#888;font-size:12px">Support Team | ${config.fromEmail}</p>`,
  });
}

function triage_priority(ticketId: string): string {
  const stored = ticketStore.get(ticketId);
  return stored?.triage.priority ?? "P2";
}

// ── SLA watchdog — escalates if ticket lingers ────────────────────────────────
setInterval(async () => {
  const now = Date.now();
  const slaMs = config.slaMinutes * 60 * 1000;

  for (const [id, { ticket, triage, openedAt }] of ticketStore) {
    if (now - openedAt > slaMs) {
      const slack = new SlackClient(config.slackToken);
      await slack.chat.postMessage({
        channel: config.slackEscalateCh,
        text: `⏰ SLA BREACH — Ticket \`${id}\` (${triage.priority}) open for ${config.slaMinutes}+ minutes. Subject: "${ticket.subject}"`,
      });
      ticketStore.delete(id); // stop repeating after first alert
    }
  }
}, 60_000); // check every minute

// ── Orchestrator ──────────────────────────────────────────────────────────────
async function processTicket(ticket: SupportTicket): Promise<void> {
  console.log(`[SupportAgent] Processing ticket ${ticket.id}`);

  const triage = await triageTicket(ticket);
  ticketStore.set(ticket.id, { ticket, triage, openedAt: Date.now() });

  if (triage.complexity === "simple" && triage.resolution) {
    // Auto-resolve: send answer directly
    await sendAutoResolution(ticket, triage.resolution);
    ticketStore.delete(ticket.id); // resolved, stop SLA timer
    return;
  }

  // Complex/critical: escalate
  const [issueUrl] = await Promise.all([
    (triage.complexity === "critical" || triage.category === "bug")
      ? createGitHubIssue(ticket, triage)
      : Promise.resolve(""),
    notifySlackSupport(ticket, triage),
    sendEscalationAck(ticket, ""),
  ]);

  if (issueUrl) {
    // Post GitHub link to Slack
    const slack = new SlackClient(config.slackToken);
    await slack.chat.postMessage({
      channel: config.slackEscalateCh,
      text: `GitHub issue created: ${issueUrl}`,
    });
  }

  console.log(`[SupportAgent] Escalated ticket ${ticket.id} — complexity=${triage.complexity} priority=${triage.priority}`);
}

// ── Express ───────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

/** Inbound ticket from any source (email parser, form, webhook) */
app.post("/webhook/ticket", async (req: Request, res: Response) => {
  try {
    const body = req.body;
    if (!body.subject || !body.body || !body.userEmail) {
      return res.status(400).json({ error: "Missing required: subject, body, userEmail" });
    }

    const ticket: SupportTicket = {
      id:          `TKT-${crypto.randomUUID().split("-")[0].toUpperCase()}`,
      subject:     body.subject,
      body:        body.body,
      userEmail:   body.userEmail,
      userName:    body.userName,
      plan:        body.plan,
      receivedAt:  new Date().toISOString(),
    };

    res.json({ status: "processing", ticketId: ticket.id });
    await processTicket(ticket);
  } catch (err) {
    console.error("[SupportAgent] Error:", err);
  }
});

/** Slack action: mark resolved */
app.post("/slack/actions", express.urlencoded({ extended: true }), async (req, res) => {
  const payload = JSON.parse(req.body.payload);
  const ticketId = payload.actions?.[0]?.value;

  if (ticketId && ticketStore.has(ticketId)) {
    ticketStore.delete(ticketId);
    res.json({ text: `✅ Ticket \`${ticketId}\` marked as resolved.` });
  } else {
    res.json({ text: "Ticket not found or already resolved." });
  }
});

/** Active tickets (for demo) */
app.get("/tickets", (_req, res) => {
  const active = Array.from(ticketStore.entries()).map(([id, { ticket, triage, openedAt }]) => ({
    id,
    subject:    ticket.subject,
    priority:   triage.priority,
    complexity: triage.complexity,
    ageMin:     Math.round((Date.now() - openedAt) / 60_000),
  }));
  res.json({ active, slaMinutes: config.slaMinutes });
});

app.get("/health", (_req, res) => res.json({ status: "ok", agent: "support-escalation" }));

app.listen(config.port, () =>
  console.log(`[SupportAgent] Running on :${config.port}`)
);
