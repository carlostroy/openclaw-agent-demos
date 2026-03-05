/**
 * Template 2: Customer Onboarding Agent
 * ─────────────────────────────────────
 * Triggered by Stripe subscription → creates Supabase account →
 * sends personalised welcome email → schedules training call → activates license
 *
 * Integrations: Stripe (webhooks) + Supabase + Resend (email)
 * Runtime: Node.js 18+
 */

import Anthropic from "@anthropic-ai/sdk";
import { Resend } from "resend";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import express, { Request, Response } from "express";
import crypto from "node:crypto";

// ── Config ───────────────────────────────────────────────────────────────────
const config = {
  anthropicKey:    process.env.ANTHROPIC_API_KEY!,
  resendKey:       process.env.RESEND_API_KEY!,
  stripeSecret:    process.env.STRIPE_SECRET_KEY!,
  stripeWebhook:   process.env.STRIPE_WEBHOOK_SECRET!,
  supabaseUrl:     process.env.SUPABASE_URL!,
  supabaseService: process.env.SUPABASE_SERVICE_ROLE_KEY!,
  fromEmail:       process.env.FROM_EMAIL ?? "welcome@yourdomain.com",
  appUrl:          process.env.APP_URL ?? "https://app.yourdomain.com",
  calLink:         process.env.CAL_LINK ?? "https://cal.com/yourteam/onboarding",
  port:            Number(process.env.PORT ?? 3002),
};

// ── Types ────────────────────────────────────────────────────────────────────
interface CustomerData {
  stripeCustomerId: string;
  subscriptionId:   string;
  plan:             string;   // e.g. "starter" | "pro" | "enterprise"
  email:            string;
  name:             string;
  company?:         string;
}

interface OnboardingResult {
  userId:      string;
  tempPassword:string;
  licenseKey:  string;
}

// ── Supabase: provision account ───────────────────────────────────────────────
async function provisionAccount(
  supabase: SupabaseClient,
  customer: CustomerData
): Promise<OnboardingResult> {
  const tempPassword = crypto.randomBytes(10).toString("base64url");
  const licenseKey   = `LC-${crypto.randomUUID().split("-")[0].toUpperCase()}-${Date.now()}`;

  // 1. Create auth user
  const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
    email:         customer.email,
    password:      tempPassword,
    email_confirm: true,
    user_metadata: {
      full_name:   customer.name,
      company:     customer.company ?? "",
      plan:        customer.plan,
      onboarded_at: new Date().toISOString(),
    },
  });
  if (authErr) throw new Error(`Auth create failed: ${authErr.message}`);

  const userId = authData.user!.id;

  // 2. Insert profile + license into DB
  await supabase.from("profiles").upsert({
    id:                  userId,
    email:               customer.email,
    full_name:           customer.name,
    company:             customer.company ?? null,
    plan:                customer.plan,
    stripe_customer_id:  customer.stripeCustomerId,
    stripe_subscription: customer.subscriptionId,
    license_key:         licenseKey,
    license_active:      true,
    created_at:          new Date().toISOString(),
  });

  // 3. Seed default workspace + onboarding checklist
  await supabase.from("workspaces").insert({
    owner_id:   userId,
    name:       customer.company ?? `${customer.name}'s workspace`,
    plan:       customer.plan,
    created_at: new Date().toISOString(),
  });

  console.log(`[OnboardAgent] Account provisioned: userId=${userId} plan=${customer.plan}`);
  return { userId, tempPassword, licenseKey };
}

// ── LLM: generate personalized welcome email ──────────────────────────────────
async function generateWelcomeEmail(customer: CustomerData, result: OnboardingResult): Promise<string> {
  const ai = new Anthropic({ apiKey: config.anthropicKey });

  const msg = await ai.messages.create({
    model:      "claude-3-5-haiku-20241022",
    max_tokens: 600,
    messages: [{
      role:    "user",
      content: `Write a warm, concise welcome email for a new customer of our AI-agent platform.
Customer: ${customer.name}${customer.company ? ` at ${customer.company}` : ""}
Plan: ${customer.plan.toUpperCase()}
Tone: friendly, professional, excited (but not over the top)

Include these details naturally in the body:
- Welcome them to the platform
- Their login: ${customer.email}
- They'll receive a password-set link separately
- License key: ${result.licenseKey}
- Link to book their onboarding call: ${config.calLink}
- App URL: ${config.appUrl}

Keep it under 180 words. Return only the email body — no subject line.`,
    }],
  });

  return (msg.content[0] as { text: string }).text.trim();
}

// ── Resend: send welcome + calendar invite ────────────────────────────────────
async function sendWelcomeEmail(customer: CustomerData, result: OnboardingResult): Promise<void> {
  const resend = new Resend(config.resendKey);
  const body   = await generateWelcomeEmail(customer, result);

  await resend.emails.send({
    from:    `The Team <${config.fromEmail}>`,
    to:      customer.email,
    subject: `Welcome to the platform, ${customer.name.split(" ")[0]}! 🎉`,
    html: `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
  <div style="background:#1d4ed8;padding:24px;border-radius:8px 8px 0 0">
    <h1 style="color:#fff;margin:0;font-size:22px">Welcome aboard! 🚀</h1>
  </div>
  <div style="background:#fff;padding:32px;border:1px solid #e5e7eb;border-radius:0 0 8px 8px">
    <p>${body.replace(/\n/g, "<br>")}</p>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">
    <div style="background:#f8fafc;padding:16px;border-radius:6px">
      <p style="margin:0;font-size:13px;color:#64748b">
        <strong>License Key:</strong> <code style="background:#e2e8f0;padding:2px 6px;border-radius:4px">${result.licenseKey}</code><br>
        <strong>Plan:</strong> ${customer.plan.toUpperCase()}<br>
        <strong>Portal:</strong> <a href="${config.appUrl}">${config.appUrl}</a>
      </p>
    </div>
    <p style="margin-top:24px">
      <a href="${config.calLink}" style="background:#1d4ed8;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">
        Book Your Onboarding Call →
      </a>
    </p>
  </div>
</div>`,
  });

  console.log(`[OnboardAgent] Welcome email sent to ${customer.email}`);
}

// ── Resend: notify internal team ──────────────────────────────────────────────
async function notifyTeam(customer: CustomerData, result: OnboardingResult): Promise<void> {
  const resend = new Resend(config.resendKey);

  await resend.emails.send({
    from:    `OnboardBot <${config.fromEmail}>`,
    to:      "team@yourdomain.com",
    subject: `🎉 New customer onboarded — ${customer.name} (${customer.plan.toUpperCase()})`,
    html: `<p>New customer provisioned:</p>
<ul>
  <li><strong>Name:</strong> ${customer.name}</li>
  <li><strong>Company:</strong> ${customer.company ?? "—"}</li>
  <li><strong>Email:</strong> ${customer.email}</li>
  <li><strong>Plan:</strong> ${customer.plan.toUpperCase()}</li>
  <li><strong>License:</strong> ${result.licenseKey}</li>
  <li><strong>Supabase UID:</strong> ${result.userId}</li>
  <li><strong>Stripe Sub:</strong> ${customer.subscriptionId}</li>
</ul>`,
  });
}

// ── Orchestrator ──────────────────────────────────────────────────────────────
async function onboardCustomer(customer: CustomerData): Promise<void> {
  const supabase = createClient(config.supabaseUrl, config.supabaseService, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const result = await provisionAccount(supabase, customer);

  await Promise.all([
    sendWelcomeEmail(customer, result),
    notifyTeam(customer, result),
  ]);

  // Log onboarding event
  await supabase.from("onboarding_events").insert({
    user_id:        result.userId,
    event:          "account_created",
    plan:           customer.plan,
    license_key:    result.licenseKey,
    stripe_sub_id:  customer.subscriptionId,
    created_at:     new Date().toISOString(),
  });

  console.log(`[OnboardAgent] Onboarding complete for ${customer.email}`);
}

// ── Express ───────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

/** Stripe webhook — triggers on new subscription */
app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const stripe = new Stripe(config.stripeSecret);
  const sig    = req.headers["stripe-signature"] as string;

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, config.stripeWebhook);
  } catch {
    return res.status(400).json({ error: "Invalid Stripe signature" });
  }

  if (event.type === "customer.subscription.created") {
    const sub      = event.data.object as Stripe.Subscription;
    const customer = await new Stripe(config.stripeSecret).customers.retrieve(
      sub.customer as string
    ) as Stripe.Customer;

    res.json({ received: true });

    await onboardCustomer({
      stripeCustomerId: customer.id,
      subscriptionId:   sub.id,
      plan:             (sub.metadata.plan ?? sub.items.data[0]?.price.nickname ?? "starter").toLowerCase(),
      email:            customer.email!,
      name:             customer.name ?? customer.email!,
      company:          customer.metadata.company,
    });
  } else {
    res.json({ received: true, ignored: event.type });
  }
});

/** Manual trigger (for demos / testing) */
app.post("/onboard", async (req: Request, res: Response) => {
  try {
    const customer = req.body as CustomerData;
    if (!customer.email || !customer.name) {
      return res.status(400).json({ error: "Missing email or name" });
    }
    res.json({ status: "processing" });
    await onboardCustomer({
      ...customer,
      stripeCustomerId: customer.stripeCustomerId ?? "manual_trigger",
      subscriptionId:   customer.subscriptionId   ?? `manual_${Date.now()}`,
      plan:             customer.plan              ?? "starter",
    });
  } catch (err) {
    console.error("[OnboardAgent] Error:", err);
  }
});

app.get("/health", (_req, res) => res.json({ status: "ok", agent: "customer-onboarding" }));

app.listen(config.port, () =>
  console.log(`[OnboardAgent] Running on :${config.port}`)
);
