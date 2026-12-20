// Drop-in replacement for api/webhook.js in https://github.com/ijk544919-sudo/cura-whatsapp-webhook
// Keeps POST /api/webhook working with Twilio Sandbox AND exposes GET /api/webhook JSON feed for the CURA dashboard.
// Optional environment variables in Vercel (Settings -> Environment Variables):
//   TWILIO_AUTH_TOKEN      - enables HMAC-SHA1 X-Twilio-Signature check when VERIFY_TWILIO_SIGNATURE=true
//   VERIFY_TWILIO_SIGNATURE - set to "true" to enforce signature validation
//   GEMINI_API_KEY         - enables Gemini structured Hinglish extraction (falls back safely if unset)
//   SUPABASE_URL           - optional Supabase project URL for durable persistence across cold starts
//   SUPABASE_SERVICE_ROLE_KEY - optional Supabase key for reading/writing ops_items & raw_messages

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

function twimlResponse(res, messageText) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(messageText)}</Message></Response>`;
  res.setHeader('Content-Type', 'text/xml');
  return res.status(200).send(xml);
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

async function readRawBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') return null; // already parsed by Vercel
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function parseRequestBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = await readRawBody(req);
  if (!raw) return {};
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  const params = new URLSearchParams(raw);
  const obj = {};
  for (const [k, v] of params.entries()) obj[k] = v;
  return obj;
}

function verifyTwilioSignature(req, params) {
  if (process.env.VERIFY_TWILIO_SIGNATURE !== 'true') return true;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const signature = req.headers['x-twilio-signature'];
  if (!authToken || !signature) return false;

  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const url = `${proto}://${host}${req.url}`;

  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + params[key];
  }

  const expected = crypto
    .createHmac('sha1', authToken)
    .update(Buffer.from(data, 'utf-8'))
    .digest('base64');

  const sigBuf = Buffer.from(String(signature));
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function heuristicExtract(rawText, senderName) {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();

  if (!text || text.length < 4 || /^(hi|hello|good morning|gm|ok|thanks|thank you|chai|bhai)$/.test(lower)) {
    return {
      type: 'NOISE',
      party_name: null,
      summary: text || 'Empty message',
      quantity: null,
      old_rate: null,
      new_rate: null,
      estimated_amount_inr: null,
      owner: senderName || 'Unassigned',
      due_at: null,
      urgency: 'LOW',
      confidence: 0.9,
      source: 'Fallback'
    };
  }

  let type = 'ORDER';
  let urgency = 'MEDIUM';
  if (/(rate|price|rupaye|rs\.?|₹|badha|kam kiya)/.test(lower)) {
    type = 'RATE_CHANGE';
    urgency = 'HIGH';
  } else if (/(hold|block|late|truck|nahi aaya|delay|stuck|issue|problem)/.test(lower)) {
    type = 'BLOCKER';
    urgency = 'HIGH';
  }

  return {
    type,
    party_name: senderName || null,
    summary: text.slice(0, 120),
    quantity: null,
    old_rate: null,
    new_rate: null,
    estimated_amount_inr: null,
    owner: senderName || 'Unassigned',
    due_at: null,
    urgency,
    confidence: 0.65,
    source: 'Fallback'
  };
}

async function extractWithGemini(rawText, senderName) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return heuristicExtract(rawText, senderName);

  const nowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().replace('Z', '+05:30');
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

  try {
    const models = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-2.5-flash'];
    let resp = null;
    let lastStatus = 404;
    for (const model of models) {
      const attempt = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
          })
        }
      );
      if (attempt.ok) {
        resp = attempt;
        break;
      }
      lastStatus = attempt.status;
    }
    if (!resp) throw new Error(`Gemini HTTP ${lastStatus}`);
    const data = await resp.json();
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) throw new Error('Empty Gemini response');
    const parsed = JSON.parse(rawJson);
    return {
      type: ['ORDER', 'BLOCKER', 'RATE_CHANGE', 'NOISE'].includes(parsed.type) ? parsed.type : 'ORDER',
      party_name: parsed.party_name || null,
      summary: parsed.summary || rawText.slice(0, 120),
      quantity: parsed.quantity || null,
      old_rate: parsed.old_rate || null,
      new_rate: parsed.new_rate || null,
      estimated_amount_inr: Number.isFinite(Number(parsed.estimated_amount_inr)) ? Number(parsed.estimated_amount_inr) : null,
      owner: parsed.owner || senderName || 'Unassigned',
      due_at: parsed.due_at || null,
      urgency: ['HIGH', 'MEDIUM', 'LOW'].includes(parsed.urgency) ? parsed.urgency : 'MEDIUM',
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
      source: 'Gemini'
    };
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
        })
      }
    );
    if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
    const data = await resp.json();
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) throw new Error('Empty Gemini response');
    const parsed = JSON.parse(rawJson);
    return {
      type: ['ORDER', 'BLOCKER', 'RATE_CHANGE', 'NOISE'].includes(parsed.type) ? parsed.type : 'ORDER',
      party_name: parsed.party_name || null,
      summary: parsed.summary || rawText.slice(0, 120),
      quantity: parsed.quantity || null,
      old_rate: parsed.old_rate || null,
      new_rate: parsed.new_rate || null,
      estimated_amount_inr: Number.isFinite(Number(parsed.estimated_amount_inr)) ? Number(parsed.estimated_amount_inr) : null,
      owner: parsed.owner || senderName || 'Unassigned',
      due_at: parsed.due_at || null,
      urgency: ['HIGH', 'MEDIUM', 'LOW'].includes(parsed.urgency) ? parsed.urgency : 'MEDIUM',
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
      source: 'Gemini 2.5 Flash'
    };
  } catch (err) {
    console.warn('[CURA] Gemini extraction fallback:', err.message);
    return heuristicExtract(rawText, senderName);
  }
}

// --- Persistence Layer (Supabase REST if configured, else in-memory) ---
function hasSupabase() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

async function supabaseFetch(path, options = {}) {
  const base = process.env.SUPABASE_URL.replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resp = await fetch(`${base}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Supabase ${resp.status}: ${text}`);
  }
  const text = await resp.text();
  return text ? JSON.parse(text) : null;
}

async function isDuplicateMessageSid(messageSid) {
  if (!messageSid) return false;
  if (hasSupabase()) {
    try {
      const rows = await supabaseFetch(`raw_messages?message_sid=eq.${encodeURIComponent(messageSid)}&select=id&limit=1`);
      return Array.isArray(rows) && rows.length > 0;
    } catch { /* fall through */ }
  }
  return seenMessageSids.has(messageSid);
}

async function recordRawMessage(msg) {
  if (msg.message_sid) seenMessageSids.add(msg.message_sid);
  memoryMessages.unshift(msg);
  if (memoryMessages.length > 100) memoryMessages.pop();

  if (hasSupabase()) {
    try {
      msg = { ...msg, body: msg.raw_text || '' };
      await supabaseFetch('raw_messages', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(msg)
      });
    } catch (err) {
      console.warn('[CURA] Supabase raw_messages insert failed:', err.message);
    }
  }
}

async function getLatestPendingItemForSender(senderPhone) {
  if (hasSupabase()) {
    try {
      const rows = await supabaseFetch(
        `ops_items?sender_phone=eq.${encodeURIComponent(senderPhone)}&status=eq.PENDING_CONFIRM&order=created_at.desc&limit=1`
      );
      if (Array.isArray(rows) && rows.length > 0) return rows[0];
    } catch (err) {
      console.warn('[CURA] Supabase pending lookup failed:', err.message);
    }
  }
  return memoryItems.find((i) => i.sender_phone === senderPhone && i.status === 'PENDING_CONFIRM') || null;
}

async function updateItemStatus(id, newStatus) {
  const mem = memoryItems.find((i) => i.id === id);
  if (mem) mem.status = newStatus;

  if (hasSupabase()) {
    try {
      await supabaseFetch(`ops_items?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status: newStatus })
      });
    } catch (err) {
      console.warn('[CURA] Supabase update failed:', err.message);
    }
  }
}

async function insertOpsItem(item) {
  memoryItems.unshift(item);
  if (memoryItems.length > 200) memoryItems.pop();

  if (hasSupabase()) {
    try {
      const rows = await supabaseFetch('ops_items', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(item)
      });
      if (Array.isArray(rows) && rows[0]) return rows[0];
    } catch (err) {
      console.warn('[CURA] Supabase ops_items insert failed:', err.message);
    }
  }
  return item;
}

async function fetchDashboardState() {
  if (hasSupabase()) {
    try {
      const [items, messages] = await Promise.all([
        supabaseFetch('ops_items?order=created_at.desc&limit=50'),
        supabaseFetch('raw_messages?order=created_at.desc&limit=50')
      ]);
      return { items: items || [], messages: messages || [], storage: 'supabase' };
    } catch (err) {
      console.warn('[CURA] Supabase fetch failed, using memory:', err.message);
    }
  }
  return { items: memoryItems, messages: memoryMessages, storage: 'memory' };
}

module.exports = async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  // GET /api/webhook -> JSON feed for the CURA Live Operations Command Center
  if (req.method === 'GET') {
    const state = await fetchDashboardState();
    return res.status(200).json({
      ok: true,
      storage: state.storage,
      geminiEnabled: Boolean(process.env.GEMINI_API_KEY),
      items: state.items,
      messages: state.messages
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = await parseRequestBody(req);

    // Optional JSON action from dashboard (approve / reject / resolve)
    if (body && body.action === 'UPDATE_STATUS' && body.id && body.status) {
      await updateItemStatus(body.id, body.status);
      return res.status(200).json({ ok: true, id: body.id, status: body.status });
    }

    if (!verifyTwilioSignature(req, body)) {
      return res.status(403).send('Forbidden: Invalid Twilio Signature');
    }

    const messageSid = body.MessageSid || body.SmsMessageSid || `sim-${Date.now()}`;
    const from = body.From || 'whatsapp:+910000000000';
    const rawText = String(body.Body || '').trim();
    const senderName = body.ProfileName || from.replace('whatsapp:', '');

    if (!rawText) {
      return twimlResponse(res, 'CURA received an empty message.');
    }

    // 1. Idempotency check
    if (await isDuplicateMessageSid(messageSid)) {
      return twimlResponse(res, '');
    }

    // 2. Check for YES / NO confirmation reply to a pending guardrail ticket
    const normalized = rawText.toUpperCase().replace(/[^A-Z ]/g, '').trim();
    if (CONFIRM_WORDS.has(normalized) || CANCEL_WORDS.has(normalized)) {
      const pending = await getLatestPendingItemForSender(from);
      if (pending) {
        const isConfirm = CONFIRM_WORDS.has(normalized);
        const nextStatus = isConfirm ? 'OPEN' : 'DISMISSED';
        await updateItemStatus(pending.id, nextStatus);
        await recordRawMessage({
          id: crypto.randomUUID(),
          message_sid: messageSid,
          sender_phone: from,
          sender_name: senderName,
          raw_text: rawText,
          direction: 'INBOUND',
          classification: isConfirm ? 'CONFIRMATION_YES' : 'CONFIRMATION_NO',
          status_label: isConfirm ? 'Confirmed -> LIVE' : 'Dismissed',
          created_at: new Date().toISOString()
        });
        const reply = isConfirm
          ? `Confirmed! "${pending.party_name || 'Ticket'}: ${pending.summary}" is now LIVE on CURA.`
          : `Dismissed "${pending.party_name || 'Ticket'}: ${pending.summary}".`;
        return twimlResponse(res, reply);
      }
    }

    // 3. Extract structured operational signal (Gemini or fallback)
    const extracted = await extractWithGemini(rawText, senderName);

    if (extracted.type === 'NOISE') {
      await recordRawMessage({
        id: crypto.randomUUID(),
        message_sid: messageSid,
        sender_phone: from,
        sender_name: senderName,
        raw_text: rawText,
        direction: 'INBOUND',
        classification: 'NOISE',
        status_label: `Noise Filtered · ${extracted.source}`,
        created_at: new Date().toISOString()
      });
      return twimlResponse(res, '');
    }

    // 4. Guardrail routing: low confidence, high-value (>1L INR), or rate changes need YES/NO confirm
    const needsConfirm =
      extracted.confidence < 0.7 ||
      extracted.type === 'RATE_CHANGE' ||
      (extracted.estimated_amount_inr && extracted.estimated_amount_inr >= 100000);

    const status = needsConfirm ? 'PENDING_CONFIRM' : 'OPEN';
    const item = await insertOpsItem({
      id: crypto.randomUUID(),
      type: extracted.type,
      status,
      urgency: extracted.urgency,
      party_name: extracted.party_name,
      summary: extracted.summary,
      quantity: extracted.quantity,
      old_rate: extracted.old_rate,
      new_rate: extracted.new_rate,
      estimated_amount_inr: extracted.estimated_amount_inr,
      owner: extracted.owner,
      due_at: extracted.due_at,
      confidence: extracted.confidence,
      source: extracted.source,
      sender_phone: from,
      sender_name: senderName,
      raw_text: rawText,
      created_at: new Date().toISOString()
    });

    await recordRawMessage({
      id: crypto.randomUUID(),
      message_sid: messageSid,
      sender_phone: from,
      sender_name: senderName,
      raw_text: rawText,
      direction: 'INBOUND',
      classification: extracted.type,
      status_label: needsConfirm ? 'Awaiting YES/NO Confirm' : `${extracted.source} · Guardrail`,
      created_at: new Date().toISOString()
    });

    const label = item.party_name ? `${item.party_name} — ` : '';
    const reply = needsConfirm
      ? `Confirmation needed (${item.type}): ${label}${item.summary}. Reply YES to confirm or NO to cancel.`
      : `Ticket raised #${item.id.slice(0, 4).toUpperCase()} (${item.type}): ${label}${item.summary} · Owner: ${item.owner}`;

    return twimlResponse(res, reply);
  } catch (err) {
    console.error('[CURA] Webhook error:', err);
    return twimlResponse(res, 'CURA encountered a temporary error processing your message.');
  }
};
