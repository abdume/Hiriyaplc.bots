# TableBot AI — Free-Only Setup Guide (Zero Cloud Run, Zero Billing)

This connects `https://abdume.github.io/Hiriyaplc.bots/` directly to your **existing Supabase Free project** using a **Supabase Edge Function** and the **free-tier Gemini API** (`gemini-3.5-flash-lite` with automatic `gemini-helium` fallback).

## 1. Confirm Your Supabase Project Is on the Free Plan
- Open **Supabase Dashboard → Organization Settings → Billing** and confirm the plan shows **Free ($0/month)**.
- Do **not** add a payment method or upgrade to Pro.

## 2. Create a Free Gemini API Key (No Billing Enabled)
- Open **Google AI Studio → Get API key** and create a key on a **Free tier** project (no billing account attached).

## 3. Add Secrets to Supabase Edge Functions
In **Supabase Dashboard → Project Settings → Edge Functions → Secrets**, add:
- `GEMINI_API_KEY` = your free-tier Gemini API key
- `ADMIN_EMAIL` = your administrator email (e.g. `umery1969@gmail.com`) so Daily Reports are admin-only
- *(Optional)* `ADMIN_PASSCODE` = extra passcode for elevating admin reports

(`SUPABASE_URL` and `SUPABASE_ANON_KEY` are injected automatically by Supabase.)

## 4. Deploy the Free Edge Function (`tablebot-ai`)
Either via **Supabase Dashboard → Edge Functions → Deploy a new function**:
- Function name: `tablebot-ai`
- Paste the contents of `supabase/functions/tablebot-ai/index.ts`
- Turn **off** "Verify JWT with legacy secret" if using asymmetric JWTs (the function verifies every caller's JWT directly with `GET /auth/v1/user`!)

Or via Supabase CLI:
```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase secrets set GEMINI_API_KEY=YOUR_FREE_KEY ADMIN_EMAIL=umery1969@gmail.com
supabase functions deploy tablebot-ai --no-verify-jwt
```

Your live free backend URL will be:
`https://YOUR_PROJECT_REF.supabase.co/functions/v1/tablebot-ai`

Test it in your browser:
`https://YOUR_PROJECT_REF.supabase.co/functions/v1/tablebot-ai/health`
You should see `{"ok":true,"hosting":"supabase-edge-free","freeTierOnly":true,...}`.

## 5. (Optional) Enable Cross-Device AI History Sync
By default, AI Chat History, Search, Saved Answers, and Voice/Language settings work **immediately with zero database changes** using isolated per-user browser storage on each device.

If you want those conversations synced across **both Android and Desktop**, review and approve `supabase/OPTIONAL_tablebot_ai_schema.sql`, then run it in **Supabase SQL Editor**. It only creates 3 isolated new tables with per-user Row-Level Security (`auth.uid() = user_id`) and never modifies any existing TableBot table.

## Free-Tier Limits to Know
- **Supabase Free Plan**: 500,000 Edge Function invocations/month; inactive free projects pause after 7 days without activity (resume with one click in Dashboard).
- **Gemini Free Tier**: Strict requests-per-minute and daily token caps (vary by model/region); requests return a clear `429` retry message when reached — never billed when no billing account is linked.
- **Free Voice**: Uses built-in device Speech Recognition and Text-to-Speech (no paid TTS billing). Amharic voice quality depends on whether the device/browser has an Amharic (`am-ET`) voice pack installed.
