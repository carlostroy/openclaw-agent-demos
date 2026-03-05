/**
 * Template 1: Lead Qualification Agent
 * ─────────────────────────────────────
 * Receives lead from form webhook → validates → scores with LLM →
 * routes to the right salesperson → sends follow-up email → notifies Slack
 *
 * Integrations: Stripe (payment webhooks) + Slack + Resend (email)
 * Runtime: Deno / Node.js 18+
 */

import Anthropic from "@anthropic-ai/sdk";
import { Resend } from "resend";
import { WebClient as SlackClient } from "@slack/web-api";
import Stripe from "stripe";
import express, { Request, Response } from "express";

// ── Config (load from env) ───────────────────────────────────────────────────
const config = {
  anthropicKey:   process.env.ANTHROPIC_API_KEY!,
  resendKey:      process.env.RESEND_API_KEY!,
  slackToken:     process.env.SLACK_BOT_TOKEN!,
  slackChannel:   process.env.SLACK_LEADS_CHANNEL ?? "#leads",
  stripeSecret:   process.env.STRIPE_SECRET_KEY!,
  stripeWebhook:  process.env.STRIPE_WEBHOOK_SECRET!,
  fromEmail:      process.env.FROM_EMAIL ?? "sales@yourdomain.com",
  port:           Number(process.env.PORT ?? 3001),
};

// ── Sales routing table ──────────────────────────────────────────────────────
const SALES_REPS: Record<string, { name: string; email: string; slackId: string }> = {
  enterprise:  { name: "Ana Lima",    email: "ana@yourdomain.com",   slackId: "U0ENTERPRISE" },
  mid_market:  { name: "Carlos Neto", email: "carlos@yourdomain.com",slackId: "U0MIDMARKET" },
  smb:         { name: "Bia Santos",  email: "bia@yourdomain.com",   slackId: "U0SMB" },
};

// ── Types ────────────────────────────────────────────────────────────────────
interface LeadPayload {
  name: string;
  email: string;
  company: string;
  interest: string;
  employees?: number;
  website?: string;
}

interface LeadScore {
  tier: "enterprise" | "mid_market" | "smb";
  score: number;          // 1–10
  urgency: "hot" | "warm" | "cold";
  summary: string;
  followUpTone: string;   // style directive for the email
}

// ── LLM: qualify & score lead ────────────────────────────────────────────────
async function qualifyLead(lead: LeadPayload): Promise<LeadScore> {
  const ai = new Anthropic({ apiKey: config.anthropicKey });

  const prompt = `You are a B2B sales qualification AI for an AI-agent platform.
Analyze this inbound lead and return ONLY valid JSON — no markdown, no explanation.

Lead:
- Name: ${lead.name}
- Company: ${lead.company}
- Email: ${lead.email}
- Employees: ${lead.employees ?? "unknown"}
- Interest: ${lead.interest}
- Website: ${lead.website ?? "n/a"}

Return exactly:
{
  "tier": "enterprise" | "mid_market" | "smb",
  "score": <1-10>,
  "urgency": "hot" | "warm" | "cold",
  "summary": "<2-sentence qualification summary>",
  "followUpTone": "<brief style directive, e.g. 'formal and ROI-focused'>"
}

Rules:
- enterprise: >500 employees or Fortune-level signals
- mid_market: 50-500 employees  
- smb: <50 employees or individual
- hot: explicit budget/timeline mentioned
- warm: clear interest, no timeline
- cold: vague interest or no company`;

  const msg = await ai.messages.create({
    model: "claude-3-5-haiku-20241022",
    max_tokens: 256,
    messages: [{ role: "user", content: prompt }],
  });

  return JSON.parse((msg.content[0] as { text: string }).text) as LeadScore;
}

// ── LLM: generate personalised follow-up email ───────────────────────────────
async function generateFollowUp(lead: LeadPayload, score: LeadScore): Promise<string> {
  const ai = new Anthropic({ apiKey: config.anthropicKey });

  const msg = await ai.messages.create({
    model: "claude-3-5-haiku-20241022",
    max_tokens: 512,
    messages: [{
      role: "user",
      content: `Write a ${score.followUpTone} follow-up email from a sales rep to ${lead.name} at ${lead.company}.
Context: ${score.summary}
The email should: thank them for interest, briefly address "${lead.interest}", and propose a 20-min call.
Keep it under 150 words. Return only the email body — no subject line.`,
    }],
  });

  return (msg.content[0] as { text: string }).text.trim();
}

// ── Resend: send follow-up to lead ───────────────────────────────────────────
async function sendFollowUpEmail(
  lead: LeadPayload,
  score: LeadScore,
  body: string,
  rep: (typeof SALES_REPS)[string]
): Promise<void> {
  const resend = new Resend(config.resendKey);

  await resend.emails.send({
    from: `${rep.name} <${config.fromEmail}>`,
    to: lead.email,
    subject: `Following up — ${lead.company} × Our AI Platform`,
    html: `<p>${body.replace(/\n/g, "<br>")}</p>
<hr>
<p style="color:#888;font-size:12px">${rep.name} | AI Platform Sales</p>`,
  });
}

// ── Slack: notify sales rep ──────────────────────────────────────────────────
async function notifySlack(
  lead: LeadPayload,
  score: LeadScore,
  rep: (typeof SALES_REPS)[string]
): Promise<void> {
  const slack = new SlackClient(config.slackToken);

  const urgencyEmoji = { hot: "🔥", warm: "🟡", cold: "❄️" }[score.urgency];

  await slack.chat.postMessage({
    channel: config.slackChannel,
    text: `${urgencyEmoji} New lead routed to <@${rep.slackId}>`,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${urgencyEmoji} *New Lead — Score ${score.score}/10*` },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Name:*\n${lead.name}` },
          { type: "mrkdwn", text: `*Company:*\n${lead.company}` },
          { type: "mrkdwn", text: `*Tier:*\n${score.tier.replace("_", " ").toUpperCase()}` },
          { type: "mrkdwn", text: `*Urgency:*\n${score.urgency.toUpperCase()}` },
        ],
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Summary:* ${score.summary}` },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Routed to:* <@${rep.slackId}> (${rep.name})` },
      },
    ],
  });
}

// ── Main handler ─────────────────────────────────────────────────────────────
async function processLead(lead: LeadPayload): Promise<void> {
  console.log(`[LeadAgent] Processing lead from ${lead.email}`);

  const score   = await qualifyLead(lead);
  const rep     = SALES_REPS[score.tier];
  const emailBody = await generateFollowUp(lead, score);

  await Promise.all([
    sendFollowUpEmail(lead, score, emailBody, rep),
    notifySlack(lead, score, rep),
  ]);

  console.log(`[LeadAgent] Done — tier=${score.tier} score=${score.score} routed=${rep.name}`);
}

// ── Express server ───────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

/** Inbound lead from form (e.g., Typeform, HubSpot Forms, custom form) */
app.post("/webhook/lead", async (req: Request, res: Response) => {
  try {
    const lead = req.body as LeadPayload;
    if (!lead.name || !lead.email || !lead.company) {
      return res.status(400).json({ error: "Missing required fields: name, email, company" });
    }
    res.json({ status: "processing", message: "Lead received — qualification running" });
    await processLead(lead); // async — don't block the response
  } catch (err) {
    console.error("[LeadAgent] Error:", err);
  }
});

/** Stripe webhook — qualify leads who start checkout (payment_intent.created) */
app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const stripe = new Stripe(config.stripeSecret);
  const sig = req.headers["stripe-signature"] as string;

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, config.stripeWebhook);
  } catch {
    return res.status(400).json({ error: "Invalid Stripe signature" });
  }

  if (event.type === "payment_intent.created") {
    const pi  = event.data.object as Stripe.PaymentIntent;
    const meta = pi.metadata;

    if (meta.email && meta.company) {
      await processLead({
        name:     meta.name ?? "Unknown",
        email:    meta.email,
        company:  meta.company,
        interest: "Initiated checkout",
        employees: meta.employees ? Number(meta.employees) : undefined,
      });
    }
  }

  res.json({ received: true });
});

app.get("/health", (_req, res) => res.json({ status: "ok", agent: "lead-qualification" }));

app.listen(config.port, () =>
  console.log(`[LeadAgent] Running on :${config.port} — endpoints: POST /webhook/lead | POST /webhook/stripe`)
);
