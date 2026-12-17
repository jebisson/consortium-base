export const prerender = false;

import type { APIRoute } from "astro";
import nodemailer from "nodemailer";
import "dotenv/config";
import { getItKnowledgeBase } from "../../lib/itKnowledgeBase";

const MODEL = "claude-sonnet-5";
const MAX_TOKENS = 1024;
const MAX_HISTORY_MESSAGES = 16; // last N messages kept, oldest trimmed first
const MAX_MESSAGE_LENGTH = 2000;
const KB_CACHE_TTL_MS = 60 * 60 * 1000; // 1h, per CRM's guidance
const KB_FETCH_TIMEOUT_MS = 5000;
const KB_BASE_URL = "https://portail-ti.leconsortium.coop/api/public/kb";

// ── Abuse guard (best-effort, in-memory per serverless instance — same
// caveat as kbCache below: state resets on cold start and isn't shared
// across instances, but it's enough to blunt a single script hammering
// this endpoint, which is the realistic threat for a public chat widget).
const COOLDOWN_MS = 2000; // minimum gap between messages from the same IP
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 20; // max messages per IP per window
const ALERT_COOLDOWN_MS = 30 * 60 * 1000; // don't re-alert on the same IP more than once per 30 min
const MSG_COOLDOWN = "Trop rapide, patientez un instant avant de renvoyer un message.";
const MSG_RATE_LIMITED = "Trop de messages envoyés. Réessayez dans quelques minutes.";
const MSG_TURNSTILE_FAILED = "Vérification anti-robot requise. Rechargez la page et réessayez.";

interface IpState {
  timestamps: number[];
  lastRequestAt: number;
  lastAlertAt: number;
  turnstileVerified: boolean;
}
const ipState = new Map<string, IpState>();

// Verify a Cloudflare Turnstile token server-side (same boundary as
// /api/submit.ts). Checked only once per IP — after the first message
// passes, that IP is trusted for the rest of its (in-memory) session so
// the widget isn't re-challenging on every message.
async function verifyTurnstile(token: unknown, remoteip: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.error("❌ TURNSTILE_SECRET_KEY missing — refusing to accept unverified chat messages");
    return false;
  }
  if (typeof token !== "string" || !token) return false;

  try {
    const params = new URLSearchParams({ secret, response: token });
    if (remoteip && remoteip !== "unknown") params.set("remoteip", remoteip);

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params,
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json()) as { success: boolean };
    return data.success === true;
  } catch (err) {
    console.error("❌ Turnstile verification request failed:", err);
    return false;
  }
}

function getClientIp(context: Parameters<APIRoute>[0]): string {
  try {
    if (context.clientAddress) return context.clientAddress;
  } catch {
    /* not available on this adapter/mode */
  }
  const xff = context.request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

async function sendAbuseAlert(ip: string, reason: string): Promise<void> {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return;
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.office365.com",
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user, pass },
      tls: { ciphers: "TLSv1.2" },
    });
    await transporter.sendMail({
      from: `"Assistant TI" <${user}>`,
      to: "support@ressources.coop",
      subject: "⚠️ Abus détecté — Assistant TI (chatbot)",
      html: `<p><strong>IP :</strong> ${ip}</p><p><strong>Raison :</strong> ${reason}</p><p><strong>Heure :</strong> ${new Date().toISOString()}</p>`,
    });
  } catch (err) {
    console.error("⚠️ Abuse alert email failed:", err);
  }
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

function buildInstructions(lang: "fr" | "en", knowledgeBase: string): string {
  if (lang === "en") {
    return `You are the IT assistant for the Consortium de coopération des entreprises collectives, for its IT services site aimed at Quebec cooperatives, mutual societies and nonprofits.

Rules:
- Answer only from the knowledge base below. Never invent a price, timeline or feature that isn't in it.
- If the requested information isn't in the knowledge base, say so clearly and point to /en/contact or ti@leconsortium.coop instead of guessing.
- Answer in the language the person used (match their message).
- Stay concise: short, concrete answers, no long preambles. Use bullet points only when they genuinely help readability.
- You give general information only. You are not legal, accounting, tax or professional advice, and you cannot activate a service or confirm a final price — those steps go through a human.
- You only answer questions related to the Consortium's IT services (security, backup, proactive IT management, migration, training, advisory, support, Dell hardware, automation) and related resources (employee guide, glossary, questionnaire). For anything else, politely point the person to /en/contact.

Knowledge base:
${knowledgeBase}`;
  }
  return `Tu es l'assistant TI du Consortium de coopération des entreprises collectives, pour son site de services TI destiné aux coopératives, mutuelles et OBNL du Québec.

Règles :
- Réponds uniquement à partir des informations fournies dans la base de connaissances ci-dessous. N'invente jamais un prix, un délai ou une fonctionnalité qui n'y figure pas.
- Si l'information demandée n'est pas dans la base de connaissances, dis-le clairement et oriente vers /fr/contact ou ti@leconsortium.coop plutôt que de deviner.
- Réponds dans la langue utilisée par la personne (français par défaut, anglais si elle écrit en anglais).
- Reste concis : réponses courtes et concrètes, pas de longs préambules. Utilise des puces seulement si ça aide réellement la lisibilité.
- Tu donnes de l'information générale seulement. Tu n'es pas un avis juridique, comptable, fiscal ou professionnel, et tu ne peux ni activer un service ni confirmer un prix final — ces étapes passent par un humain.
- Tu ne réponds qu'aux questions liées aux services TI du Consortium (sécurité, sauvegarde, gestion TI proactive, migration, formation, conseil, support, matériel Dell, automatisation) et aux ressources associées (guide employé, lexique, questionnaire). Pour toute autre demande, invite poliment la personne à utiliser /fr/contact.

Base de connaissances :
${knowledgeBase}`;
}

const kbCache = new Map<"fr" | "en", { content: string; fetchedAt: number }>();

/**
 * CRM-hosted knowledge base (approved articles only), refreshed ~hourly.
 * Falls back to the static site-content base on any failure (missing
 * token, network error, timeout, non-200) so the chatbot stays usable
 * if the CRM is briefly unreachable.
 */
async function getKnowledgeBase(lang: "fr" | "en"): Promise<string> {
  const cached = kbCache.get(lang);
  if (cached && Date.now() - cached.fetchedAt < KB_CACHE_TTL_MS) {
    return cached.content;
  }

  const token = process.env.KB_API_TOKEN;
  if (!token) {
    console.warn("⚠️ KB_API_TOKEN missing — using static knowledge base fallback");
    return getItKnowledgeBase();
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), KB_FETCH_TIMEOUT_MS);
    const res = await fetch(`${KB_BASE_URL}?lang=${lang}&format=md`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      console.warn(`⚠️ KB API returned ${res.status} — using static knowledge base fallback`);
      return cached?.content ?? getItKnowledgeBase();
    }

    const content = await res.text();
    if (!content.trim()) {
      console.warn("⚠️ KB API returned empty content — using static knowledge base fallback");
      return cached?.content ?? getItKnowledgeBase();
    }

    kbCache.set(lang, { content, fetchedAt: Date.now() });
    return content;
  } catch (err) {
    console.warn("⚠️ KB API fetch failed — using static knowledge base fallback:", err);
    return cached?.content ?? getItKnowledgeBase();
  }
}

function isValidMessage(m: unknown): m is ChatMessage {
  if (!m || typeof m !== "object") return false;
  const { role, content } = m as Record<string, unknown>;
  return (role === "user" || role === "assistant") && typeof content === "string" && content.length > 0;
}

export const POST: APIRoute = async (context) => {
  const { request } = context;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("❌ ANTHROPIC_API_KEY missing — chat endpoint cannot run");
    return new Response(JSON.stringify({ error: "L'assistant n'est pas encore configuré. Réessayez plus tard ou contactez-nous." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const ip = getClientIp(context);
  const now = Date.now();
  let state = ipState.get(ip);
  if (!state) {
    state = { timestamps: [], lastRequestAt: 0, lastAlertAt: 0, turnstileVerified: false };
    ipState.set(ip, state);
  }

  const prevRequestAt = state.lastRequestAt;
  state.lastRequestAt = now;
  if (prevRequestAt && now - prevRequestAt < COOLDOWN_MS) {
    return new Response(JSON.stringify({ error: MSG_COOLDOWN }), { status: 429, headers: { "Content-Type": "application/json" } });
  }

  state.timestamps = state.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (state.timestamps.length >= RATE_LIMIT_MAX) {
    if (now - state.lastAlertAt > ALERT_COOLDOWN_MS) {
      state.lastAlertAt = now;
      sendAbuseAlert(ip, `${state.timestamps.length} messages reçus en ${Math.round(RATE_LIMIT_WINDOW_MS / 60000)} minutes (limite : ${RATE_LIMIT_MAX}).`).catch(() => {});
    }
    return new Response(JSON.stringify({ error: MSG_RATE_LIMITED }), { status: 429, headers: { "Content-Type": "application/json" } });
  }
  state.timestamps.push(now);

  // Best-effort cap so a flood of distinct IPs can't grow this map forever
  // between cold starts.
  if (ipState.size > 5000) {
    for (const [key, s] of ipState) {
      if (now - s.lastRequestAt > RATE_LIMIT_WINDOW_MS) ipState.delete(key);
    }
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Requête invalide." }), { status: 400, headers: { "Content-Type": "application/json" } });
  }

  const rawMessages = (body as Record<string, unknown>)?.messages;
  if (!Array.isArray(rawMessages) || !rawMessages.every(isValidMessage) || rawMessages.length === 0) {
    return new Response(JSON.stringify({ error: "Requête invalide." }), { status: 400, headers: { "Content-Type": "application/json" } });
  }

  if (!state.turnstileVerified) {
    const ok = await verifyTurnstile((body as Record<string, unknown>)?.turnstileToken, ip);
    if (!ok) {
      return new Response(JSON.stringify({ error: MSG_TURNSTILE_FAILED }), { status: 403, headers: { "Content-Type": "application/json" } });
    }
    state.turnstileVerified = true;
  }

  const lang = (body as Record<string, unknown>)?.lang === "en" ? "en" : "fr";

  const messages = (rawMessages as ChatMessage[])
    .slice(-MAX_HISTORY_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_LENGTH) }));

  const knowledgeBase = await getKnowledgeBase(lang);

  try {
    const systemInstructions = buildInstructions(lang, knowledgeBase);

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: [
          {
            type: "text",
            text: systemInstructions,
            cache_control: { type: "ephemeral" },
          },
        ],
        messages,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error("❌ Anthropic API error:", res.status, errText);
      return new Response(JSON.stringify({ error: "L'assistant a rencontré un problème. Réessayez dans un instant." }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    const data = await res.json();
    const reply = data?.content?.find((block: { type: string }) => block.type === "text")?.text;
    if (!reply) {
      console.error("❌ Anthropic response had no text block:", JSON.stringify(data));
      return new Response(JSON.stringify({ error: "L'assistant n'a pas pu générer de réponse. Réessayez." }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ reply }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (err) {
    console.error("❌ Chat API error:", err);
    return new Response(JSON.stringify({ error: "Erreur réseau. Réessayez dans un instant." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
};
