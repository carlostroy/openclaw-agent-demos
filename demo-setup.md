# OpenClaw Agent Demos — Setup Guide

3 production-ready AI agents for sales demos. Each runs as a live webhook server integrated with real systems.

---

## Quick Start (5 min)

```bash
git clone <this-repo>
cd openclaw-agent-demos
npm install
cp .env.example .env      # fill in your keys
npm run t1                # start Template 1
```

---

## Template 1 — Lead Qualification Agent

**What it does:**
- Receives inbound lead from any form (Typeform, HubSpot, custom)
- Scores lead 1–10 with Claude AI (tier: enterprise / mid-market / SMB)
- Routes to the right salesperson automatically
- Sends personalised follow-up email via Resend
- Posts Slack notification with lead card

**Demo flow:**
```bash
curl -X POST http://localhost:3001/webhook/lead \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Sarah Chen",
    "email": "sarah@acmecorp.com",
    "company": "Acme Corp",
    "interest": "Automate our customer onboarding with AI agents",
    "employees": 250
  }'
```

**Watch:** Slack gets a lead card in 3s, email sent to `sarah@acmecorp.com`

**Integrations:** Stripe · Slack · Resend  
**Port:** 3001

---

## Template 2 — Customer Onboarding Agent

**What it does:**
- Fires on `customer.subscription.created` Stripe webhook
- Creates Supabase account + profile + workspace automatically
- Generates personalised welcome email with Claude AI
- Sends welcome email with login + license key via Resend
- Books onboarding call slot (Cal.com link)
- Notifies internal team

**Demo flow:**
```bash
# Manual trigger (skip Stripe for demo):
curl -X POST http://localhost:3002/onboard \
  -H "Content-Type: application/json" \
  -d '{
    "name": "João Silva",
    "email": "joao@startup.com.br",
    "company": "Startup BR",
    "plan": "pro"
  }'
```

**Watch:** Supabase user created + welcome email arrives in inbox

**Integrations:** Stripe · Supabase · Resend  
**Port:** 3002

---

## Template 3 — Support Escalation Agent

**What it does:**
- Receives support ticket from any source
- Claude triages: simple / complex / critical
- Simple tickets: auto-resolved with AI answer (no human needed)
- Complex/critical: escalates to Slack + creates GitHub issue
- SLA watchdog: alerts if ticket open beyond threshold
- Slack button to mark resolved

**Demo flow:**
```bash
# Simple ticket (auto-resolved):
curl -X POST http://localhost:3003/webhook/ticket \
  -H "Content-Type: application/json" \
  -d '{
    "subject": "How do I connect my Slack workspace?",
    "body": "Hi, I just signed up and cant figure out how to connect Slack. Where do I find the integration settings?",
    "userEmail": "user@example.com",
    "plan": "starter"
  }'

# Critical ticket (escalates to Slack + GitHub):
curl -X POST http://localhost:3003/webhook/ticket \
  -H "Content-Type: application/json" \
  -d '{
    "subject": "URGENT: Production API returning 500 for all requests",
    "body": "All our API calls have been failing since 14:00 UTC. We have 500 customers impacted. Need immediate help.",
    "userEmail": "cto@bigcorp.com",
    "plan": "enterprise"
  }'
```

**Watch:** Simple ticket → email reply in 5s. Critical → Slack alert + GitHub issue created.

**Integrations:** Slack · GitHub · Resend  
**Port:** 3003

---

## Environment Variables

```env
# All agents
ANTHROPIC_API_KEY=sk-ant-...

# Email (all agents)
RESEND_API_KEY=re_...
FROM_EMAIL=demos@yourdomain.com

# Template 1 + 2 — Stripe
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...

# Template 1 — Slack
SLACK_BOT_TOKEN=xoxb-...
SLACK_LEADS_CHANNEL=#leads

# Template 2 — Supabase
SUPABASE_URL=https://xxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...
APP_URL=https://app.yourdomain.com
CAL_LINK=https://cal.com/yourteam/onboarding

# Template 3 — Slack + GitHub
SLACK_BOT_TOKEN=xoxb-...
SLACK_SUPPORT_CHANNEL=#support
SLACK_ESCALATE_CHANNEL=#support-escalations
GITHUB_TOKEN=ghp_...
GITHUB_OWNER=your-org
GITHUB_REPO=your-repo
SLA_MINUTES=60
```

---

## Architecture

```
Inbound (webhook/form/Stripe)
    │
    ▼
┌─────────────────────┐
│   Express Server    │  ← webhook endpoint
└─────────────────────┘
    │
    ▼
┌─────────────────────┐
│   Claude AI (LLM)   │  ← qualify / triage / generate
└─────────────────────┘
    │
    ├─→ Email (Resend)
    ├─→ Slack notification
    ├─→ Supabase (account creation)
    └─→ GitHub (issue creation)
```

---

## Demo Tips

- Use [ngrok](https://ngrok.com) to expose local ports: `ngrok http 3001`
- Set ngrok URL as your Stripe/form webhook endpoint
- All 3 agents can run simultaneously on different ports
- `/health` endpoint on each for liveness checks
- `/tickets` on Template 3 shows active SLA queue
