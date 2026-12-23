import { NextResponse } from "next/server"
import { recordStep } from "@/lib/record-check"
import { consentFor, sealConsent } from "@/lib/consent-server"
import config from "@/lib/config"

// Simple in-memory rate limiter (resets on deploy/restart)
const submissionLog = new Map<string, { count: number; firstSubmit: number }>()

function isRateLimited(ip: string): boolean {
  const now = Date.now()
  const window = 60 * 60 * 1000 // 1 hour
  // Max 6 per IP per hour — one user fires both 'early' and 'complete' from the same IP
  const maxSubmissions = 6

  const entry = submissionLog.get(ip)
  if (!entry) {
    submissionLog.set(ip, { count: 1, firstSubmit: now })
    return false
  }

  if (now - entry.firstSubmit > window) {
    submissionLog.set(ip, { count: 1, firstSubmit: now })
    return false
  }

  entry.count++
  return entry.count > maxSubmissions
}

export async function POST(request: Request) {
  try {
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      || request.headers.get("x-real-ip")
      || "unknown"

    if (isRateLimited(ip)) {
      return NextResponse.json(
        { success: false, error: "Too many submissions. Please try again later." },
        { status: 429 }
      )
    }

    let data = await request.json()
    const stage = data.lead_stage || 'complete'

    // Honeypot — silently 200 without forwarding to n8n. Bots fill every
    // field they can find; humans never see hp_company. Return success so
    // the bot moves on instead of probing for what failed.
    if (typeof data.hp_company === "string" && data.hp_company.trim().length > 0) {
      return NextResponse.json({ success: true, stage })
    }

    // Both stages already carry name/email/phone/address (Stage 1 collects them)
    const phone = (data.phone || "").replace(/\D/g, "").replace(/^1/, "")
    if (phone.length !== 10) {
      return NextResponse.json({ success: false, error: "Invalid phone" }, { status: 400 })
    }

    const email = (data.email || "").trim().toLowerCase()
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ success: false, error: "Invalid email" }, { status: 400 })
    }

    if (!(data.name || "").trim()) {
      return NextResponse.json({ success: false, error: "Name required" }, { status: 400 })
    }

    if (!(data.address || "").trim()) {
      return NextResponse.json({ success: false, error: "Address required" }, { status: 400 })
    }

    // Property-record form only (record_check, see lib/record-check.ts): check the house on
    // public records. Every other post comes back untouched and is forwarded as before.
    const rec = await recordStep(data)
    data = rec.data

    // lead_stage: a property-record post screened out is sent as "disqualified" (same as stage otherwise).
    const payload = { ...data, server_ip: ip, lead_stage: data.lead_stage || stage }

    // Proof of the agreement (lib/consent-server.ts): stamped here, never taken from the browser.
    // Two-step: made on the early post (contact screen) and carried, sealed, to the complete or
    // disqualified post, so whichever row the tracker keeps has it.
    delete payload.consent
    delete payload.consent_token
    const consent = consentFor(request, ip, config.companyName, data, stage)
    if (consent) payload.consent = consent
    const consentToken = consent && stage === "early" ? sealConsent(consent, data.phone) : undefined

    // Webhook routing: same URL for both stages by default; n8n branches on `lead_stage`.
    // Optional override via WEBHOOK_URL_EARLY / WEBHOOK_URL_COMPLETE.
    const earlyUrl = process.env.WEBHOOK_URL_EARLY || process.env.WEBHOOK_URL
    const completeUrl = process.env.WEBHOOK_URL_COMPLETE || process.env.WEBHOOK_URL
    const webhookUrl = payload.lead_stage === 'early' ? earlyUrl : completeUrl

    if (webhookUrl && !rec.skipWebhook) {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    }

    // --- GoFunnel external webhook: forward the lead for gf_sid attribution ---
    try {
      const GF_CREDENTIAL_ID = process.env.GOFUNNEL_WEBHOOK_CREDENTIAL_ID || "1ee16e7a-7d6e-469c-8f16-b1dd4bb54f8b"
      const GF_BEARER = process.env.GOFUNNEL_WEBHOOK_SECRET || "22cece1a-dd97-42e7-8477-5c09e83f3a7c"
      if (GF_CREDENTIAL_ID && GF_BEARER && !rec.skipGoFunnel) {
        const gfCookie = request.headers.get("cookie") || ""
        const gfMatch = gfCookie.match(/(?:^|; )gf_sid=([^;]*)/)
        const gfSid = (data.gf_sid || (gfMatch ? decodeURIComponent(gfMatch[1]) : "") || "").toString().trim()
        const gfStr = (v: unknown) => (typeof v === "string" && v ? v : undefined)
        const gfName = ((data.name || "") as string).trim().split(/\s+/).filter(Boolean)
        const gfPayload = {
          type: "survey_submitted",
          email: email || undefined,
          phone: phone || undefined,
          firstName: gfStr(data.firstName) || gfName[0] || undefined,
          lastName: gfStr(data.lastName) || (gfName.length > 1 ? gfName.slice(1).join(" ") : undefined),
          sid: gfSid || undefined,
          formId: "oc-home-buyers-survey",
          formTitle: "OC Home Buyers Survey",
          idempotencyKey: gfStr(data.meta_event_id),
          leadQuestions: {
            is_legal_owner: gfStr(data.isLegalOwner),
            listed_on_market: gfStr(data.listedOnMarket),
            property_type: gfStr(data.propertyType),
            timeline: gfStr(data.timeline),
            asking_price: gfStr(data.askingPrice),
            condition: gfStr(data.condition),
            reason: gfStr(data.reason),
          },
          data: {
            qualified: data.qualified === true,
            lead_score: data.lead_score,
            lead_quality: data.lead_quality,
            meta_event_id: data.meta_event_id,
            meta_event_name: data.meta_event_name,
            meta_value: data.meta_value,
            address: data.address,
            state: data.state,
            city: data.city,
            county: data.county,
            utm_source: data.utm_source,
            utm_medium: data.utm_medium,
            utm_campaign: data.utm_campaign,
            utm_content: data.utm_content,
            utm_term: data.utm_term,
            fbclid: data.fbclid,
            gclid: data.gclid,
            msclkid: data.msclkid,
            ttclid: data.ttclid,
            referrer: data.referrer,
            landing_page: data.landing_page,
          },
        }
        await fetch(`https://app.gofunnel.ai/api/v2/webhooks/external?credential_id=${GF_CREDENTIAL_ID}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${GF_BEARER}` },
          body: JSON.stringify(gfPayload),
        }).catch(() => {})
      }
    } catch {}

    return NextResponse.json({ success: true, stage, ...rec.response, ...(consentToken ? { consent_token: consentToken } : {}) })
  } catch {
    return NextResponse.json({ success: false }, { status: 500 })
  }
}
