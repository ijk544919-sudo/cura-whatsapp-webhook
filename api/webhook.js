// Drop-in replacement for api/webhook.js in https://github.com/ijk544919-sudo/cura-whatsapp-webhook
// Keeps POST /api/webhook working with Twilio Sandbox AND exposes GET /api/webhook JSON feed for the CURA Android app.
// Optional environment variables in Vercel (Settings -> Environment Variables):
//   TWILIO_AUTH_TOKEN          - enables HMAC-SHA1 X-Twilio-Signature check when VERIFY_TWILIO_SIGNATURE=true
//   VERIFY_TWILIO_SIGNATURE    - set to "true" to enforce signature validation
//   GEMINI_API_KEY             - enables Gemini structured Hinglish extraction (falls back safely if unset)
//   SUPABASE_URL               - optional Supabase project URL for durable persistence across cold starts
//   SUPABASE_SERVICE_ROLE_KEY  - optional Supabase key for reading/writing ops_items & raw_messages

const crypto = require('crypto');

const CONFIRM_WORDS = new Set(['YES', 'HAAN', 'HAN', 'CONFIRM', 'OK YES', 'HA']);
const CANCEL_WORDS = new Set(['NO', 'CANCEL', 'NAHI', 'NAH', 'REJECT']);

// In-memory store (persists for warm serverless instances when Supabase env vars are not set yet)
const seenMessageSids = new Set();
const memoryItems = [];
const memoryMessages = [];

function escapeXml(str) {
  return String(str || '').replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case "'": return '&apos;';
      case '"': return '&quot;';
      default: return c;
    }
  });
}

function twimlReply(res, messageText) {
  res.setHeader('Content-Type', 'text/xml; charset=utf-8');
  const xml = messageText
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(messageText)}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
  return res.status(200).send(xml);
}

async function readRawBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseFormParams(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length > 0) {
    return req.body;
  }
  const raw = await readRawBody(req);
  if (!raw) return {};
  if (ct.includes('application/json')) {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  const params = {};
  const sp = new URLSearchParams(raw);
  for (const [k, v] of sp.entries()) params[k] = v;
  return params;
}

function verifyTwilioSignature(req, params) {
  if (process.env.VERIFY_TWILIO_SIGNATURE !== 'true') return true;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) return true;
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return false;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const url = `${proto}://${host}${req.url}`;
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + params[key];
  }
  const expected = crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

async function extractWithGeminiOrFallback(rawText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    try {
      const nowIST = new Date().toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'full',
        timeStyle: 'short',
      });
      const prompt = `You are CURA, an operations AI for Indian B2B factories.
Current IST Time: ${nowIST}
Incoming WhatsApp message: "${rawText}"
Return strict JSON with keys:
- type: "ORDER" | "BLOCKER" | "RATE_CHANGE" | "NOISE"
- party_name: string or null
- summary: short 1-line English summary
- quantity: string or null
- old_rate: string or null
- new_rate: string or null
- estimated_amount_inr: integer or null
- owner: string (person mentioned or "Unassigned")
- due_at: ISO-8601 +05:30 string or null
- urgency: "HIGH" | "MEDIUM" | "LOW"
- confidence: number 0.0 to 1.0`;
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
        }),
      });
      if (r.ok) {
        const json = await r.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          const parsed = JSON.parse(text);
          return { ...parsed, source: 'Twilio · Gemini' };
        }
      }
    } catch (err) {
      console.warn('Gemini extraction fallback triggered:', err.message);
    }
  }
  // Deterministic lightweight fallback so Twilio never receives a 500
  const lower = rawText.toLowerCase();
  if (/^(hi|hello|good morning|gm|ok|thanks|thank you|chai|bhai)/.test(lower) && rawText.length < 40) {
    return { type: 'NOISE', summary: rawText, owner: 'Unassigned', urgency: 'LOW', confidence: 0.9, source: 'Twilio · Rules' };
  }
  const type = /(rate|price|rupaye|rs\.?|₹|badha|kam kiya)/.test(lower)
    ? 'RATE_CHANGE'
    : /(hold|block|late|truck|nahi aaya|delay|stuck|issue|problem)/.test(lower)
      ? 'BLOCKER'
      : 'ORDER';
  return {
    type,
    party_name: null,
    summary: rawText.slice(0, 120),
    quantity: null,
    old_rate: null,
    new_rate: null,
    estimated_amount_inr: null,
    owner: 'Unassigned',
    due_at: null,
    urgency: type === 'BLOCKER' ? 'HIGH' : 'MEDIUM',
    confidence: type === 'RATE_CHANGE' ? 0.78 : 0.88,
    source: 'Twilio · Rules',
  };
}

async function supabaseFetch(path, options = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return null;
  const res = await fetch(`${base.replace(/\/$/, '')}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    console.warn('Supabase REST warning:', res.status, await res.text());
    return null;
  }
  return res.json();
}

function hasSupabase() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // GET /api/webhook — live JSON sync feed for CURA Android app
  if (req.method === 'GET') {
    try {
      if (hasSupabase()) {
        const items = (await supabaseFetch('ops_items?order=created_at.desc&limit=50')) || [];
        const messages = (await supabaseFetch('raw_messages?order=created_at.asc&limit=80')) || [];
        return res.status(200).json({ ok: true, webhook_version: 2, storage: 'supabase', items, messages });
      }
      return res.status(200).json({
        ok: true,
        webhook_version: 2,
        storage: 'memory',
        items: memoryItems.slice().reverse(),
        messages: memoryMessages.slice(-80),
      });
    } catch (err) {
      console.error('GET /api/webhook error:', err);
      return res.status(200).json({ ok: true, webhook_version: 2, storage: 'memory', items: memoryItems, messages: memoryMessages });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const params = await parseFormParams(req);
    if (!verifyTwilioSignature(req, params)) {
      return res.status(403).send('Invalid Twilio signature');
    }
    const body = String(params.Body || '').trim();
    const from = String(params.From || 'whatsapp:unknown').trim();
    const messageSid = String(params.MessageSid || '').trim();
    if (!body) {
      return twimlReply(res, 'Send an order, blocker, rate update, or reply YES/NO.');
    }

    // Deduplicate Twilio retries by MessageSid (memory + Supabase)
    if (messageSid) {
      if (seenMessageSids.has(messageSid)) {
        return twimlReply(res, '');
      }
      if (hasSupabase()) {
        const dup = await supabaseFetch(`raw_messages?message_sid=eq.${encodeURIComponent(messageSid)}&select=id&limit=1`);
        if (dup && dup.length > 0) {
          seenMessageSids.add(messageSid);
          return twimlReply(res, '');
        }
      }
      seenMessageSids.add(messageSid);
      if (seenMessageSids.size > 500) {
        seenMessageSids.delete(seenMessageSids.values().next().value);
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const inboundId = messageSid || crypto.randomUUID();
    const inboundRow = {
      id: inboundId,
      message_sid: messageSid || null,
      sender_phone: from,
      body,
      direction: 'INBOUND',
      created_at: nowIso,
      created_at_millis: nowMs,
    };
    memoryMessages.push(inboundRow);
    if (hasSupabase()) {
      await supabaseFetch('raw_messages', {
        method: 'POST',
        body: JSON.stringify({
          message_sid: messageSid || null,
          sender_phone: from,
          body,
          direction: 'INBOUND',
        }),
      });
    }

    // Deterministic YES / NO Interceptor (0 AI Calls)
    const upper = body.toUpperCase().replace(/[^A-Z ]/g, '').trim();
    if (CONFIRM_WORDS.has(upper) || CANCEL_WORDS.has(upper)) {
      const isConfirm = CONFIRM_WORDS.has(upper);
      const nextStatus = isConfirm ? 'ACTIVE' : 'DISCARDED';
      let pending = memoryItems
        .slice()
        .reverse()
        .find((it) => it.sender_phone === from && it.status === 'PENDING_CONFIRM');
      if (!pending && hasSupabase()) {
        const rows = await supabaseFetch(`ops_items?sender_phone=eq.${encodeURIComponent(from)}&status=eq.PENDING_CONFIRM&order=created_at.desc&limit=1`);
        if (rows && rows.length > 0) pending = rows[0];
      }
      if (!pending) {
        const msg = 'No pending CURA item found to confirm or discard.';
        memoryMessages.push({
          id: crypto.randomUUID(),
          sender_phone: from,
          body: msg,
          direction: 'OUTBOUND',
          route_badge: '0 AI Calls · Interceptor',
          created_at: new Date().toISOString(),
          created_at_millis: Date.now(),
        });
        if (hasSupabase()) {
          await supabaseFetch('raw_messages', {
            method: 'POST',
            body: JSON.stringify({
              sender_phone: from,
              body: msg,
              direction: 'OUTBOUND',
              route_badge: '0 AI Calls · Interceptor',
            }),
          });
        }
        return twimlReply(res, msg);
      }

      pending.status = nextStatus;
      if (hasSupabase() && pending.id) {
        await supabaseFetch(`ops_items?id=eq.${encodeURIComponent(pending.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
      }
      const reply = isConfirm
        ? `Confirmed! "${pending.party_name || 'Ticket'}: ${pending.summary}" is now LIVE on CURA.`
        : `Dismissed "${pending.party_name || 'Ticket'}: ${pending.summary}".`;

      memoryMessages.push({
        id: crypto.randomUUID(),
        sender_phone: from,
        body: reply,
        direction: 'OUTBOUND',
        route_badge: '0 AI Calls · Interceptor',
        linked_ops_item_id: pending.id,
        created_at: new Date().toISOString(),
        created_at_millis: Date.now(),
      });
      if (hasSupabase()) {
        await supabaseFetch('raw_messages', {
          method: 'POST',
          body: JSON.stringify({
            sender_phone: from,
            body: reply,
            direction: 'OUTBOUND',
            route_badge: '0 AI Calls · Interceptor',
            linked_ops_item_id: pending.id,
          }),
        });
      }
      return twimlReply(res, reply);
    }

    // Structured extraction
    const extracted = await extractWithGeminiOrFallback(body);
    if (extracted.type === 'NOISE') {
      memoryMessages.push({
        id: crypto.randomUUID(),
        sender_phone: from,
        body: 'Silent drop: casual message filtered from board.',
        direction: 'OUTBOUND',
        route_badge: `Noise Filtered · ${extracted.source}`,
        created_at: new Date().toISOString(),
        created_at_millis: Date.now(),
      });
      if (hasSupabase()) {
        await supabaseFetch('raw_messages', {
          method: 'POST',
          body: JSON.stringify({
            sender_phone: from,
            body: 'Silent drop: casual message filtered from board.',
            direction: 'OUTBOUND',
            route_badge: `Noise Filtered · ${extracted.source}`,
          }),
        });
      }
      return twimlReply(res, '');
    }

    const needsConfirm = extracted.type === 'RATE_CHANGE' || (extracted.confidence || 0) < 0.85;
    const status = needsConfirm ? 'PENDING_CONFIRM' : 'ACTIVE';
    const itemId = crypto.randomUUID();
    const item = {
      id: itemId,
      message_sid: messageSid || null,
      sender_phone: from,
      type: extracted.type || 'ORDER',
      status,
      party_name: extracted.party_name || null,
      summary: extracted.summary || body.slice(0, 120),
      quantity: extracted.quantity || null,
      old_rate: extracted.old_rate || null,
      new_rate: extracted.new_rate || null,
      estimated_amount_inr: extracted.estimated_amount_inr || null,
      owner: extracted.owner || 'Unassigned',
      due_at: extracted.due_at || null,
      urgency: extracted.urgency || 'MEDIUM',
      confidence: extracted.confidence ?? 0.85,
      raw_text: body,
      source: extracted.source || 'Twilio Webhook',
      created_at: nowIso,
      created_at_millis: nowMs,
    };

    memoryItems.push(item);
    if (hasSupabase()) {
      const inserted = await supabaseFetch('ops_items', {
        method: 'POST',
        body: JSON.stringify({
          message_sid: item.message_sid,
          sender_phone: item.sender_phone,
          type: item.type,
          status: item.status,
          party_name: item.party_name,
          summary: item.summary,
          quantity: item.quantity,
          old_rate: item.old_rate,
          new_rate: item.new_rate,
          estimated_amount_inr: item.estimated_amount_inr,
          owner: item.owner,
          due_at: item.due_at,
          urgency: item.urgency,
          confidence: item.confidence,
          raw_text: item.raw_text,
          source: item.source,
        }),
      });
      if (inserted?.[0]?.id) item.id = inserted[0].id;
    }

    const label = item.party_name ? `${item.party_name} — ` : '';
    const reply = needsConfirm
      ? `Confirmation needed (${item.type}): ${label}${item.summary}. Reply YES to confirm or NO to cancel.`
      : `Ticket raised #${item.id.slice(0, 4).toUpperCase()} (${item.type}): ${label}${item.summary} · Owner: ${item.owner}`;
    const outboundBadge = needsConfirm ? `${item.source} · Guardrail` : item.source;
    memoryMessages.push({
      id: crypto.randomUUID(),
      sender_phone: from,
      body: reply,
      direction: 'OUTBOUND',
      route_badge: outboundBadge,
      linked_ops_item_id: item.id,
      created_at: new Date().toISOString(),
      created_at_millis: Date.now(),
    });
    if (hasSupabase()) {
      await supabaseFetch('raw_messages', {
        method: 'POST',
        body: JSON.stringify({
          sender_phone: from,
          body: reply,
          direction: 'OUTBOUND',
          route_badge: outboundBadge,
          linked_ops_item_id: item.id,
        }),
      });
    }
    return twimlReply(res, reply);
  } catch (err) {
    console.error('CURA Webhook error (safe 200 returned):', err);
    return twimlReply(res, 'CURA received your message and is retrying. Please try again in a moment.');
  }
};
