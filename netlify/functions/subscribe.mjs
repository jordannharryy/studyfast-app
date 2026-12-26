// StudyFast subscribe proxy
// URL: /.netlify/functions/subscribe
// The Sender token is read from the Netlify environment variable SENDER_API_KEY.
// Never paste the token into this file, Webflow, index.html or a chat.

const ALLOWED_ORIGINS = [
  'https://studyfast.uk',
  'https://www.studyfast.uk',
  'https://app.studyfast.uk'
];

// Only these Sender groups can be joined from the public forms.
const ALLOWED_GROUPS = [
  'aArK61', // 7-day programme
  'aMXZEm', // 7-day programme ID used in index.html
  'bomgmA', // blog embed
  'dyzvzz', // exit intent
  'bomjxk'  // Jordan Minutes
];

const SENDER_API = 'https://api.sender.net/v2';
const EMAIL_RE = /^[^\s@<>()"',;:\\]+@[^\s@<>()"',;:\\]+\.[^\s@<>()"',;:\\]{2,}$/;

// Basic per-IP limit. It lives in memory, so it resets when the function restarts.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > MAX_PER_WINDOW;
}

// Letters, spaces, apostrophes and hyphens only. This stops anyone putting a
// link into {{ firstname }} and having your emails deliver it.
function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[^\p{L}\p{M} '’\-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function reply(status, body, origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Vary': 'Origin'
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  return new Response(body ? JSON.stringify(body) : null, { status, headers });
}

function sender(path, token, payload) {
  return fetch(SENDER_API + path, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(4000)
  });
}

export default async (req, context) => {
  const origin = req.headers.get('origin') || '';
  if (!ALLOWED_ORIGINS.includes(origin)) return reply(403, { error: 'Forbidden' });
  if (req.method === 'OPTIONS') return reply(204, null, origin);
  if (req.method !== 'POST') return reply(405, { error: 'Method not allowed' }, origin);
  if (!(req.headers.get('content-type') || '').includes('application/json')) {
    return reply(415, { error: 'JSON only' }, origin);
  }

  if (rateLimited(context?.ip || 'unknown')) {
    return reply(429, { error: 'Too many attempts' }, origin);
  }

  let data;
  try {
    const raw = await req.text();
    if (raw.length > 2000) return reply(413, { error: 'Too large' }, origin);
    data = JSON.parse(raw);
  } catch {
    return reply(400, { error: 'Bad request' }, origin);
  }
  if (!data || typeof data !== 'object') return reply(400, { error: 'Bad request' }, origin);

  // Honeypot: people never see this field, bots fill it in. Pretend it worked.
  if (data.website) return reply(200, { ok: true }, origin);

  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return reply(400, { error: 'Invalid email' }, origin);
  }

  const groups = Array.isArray(data.groups)
    ? [...new Set(data.groups.filter(g => ALLOWED_GROUPS.includes(g)))].slice(0, 1)
    : [];
  if (!groups.length) return reply(400, { error: 'Invalid group' }, origin);

  const token = Netlify.env.get('SENDER_API_KEY');
  if (!token) {
    console.error('SENDER_API_KEY is not set');
    return reply(500, { error: 'Server not configured' }, origin);
  }

  try {
    const payload = { email, groups, trigger_automation: true };
    const firstname = cleanName(data.firstname);
    if (firstname) payload.firstname = firstname;

    const created = await sender('/subscribers', token, payload);
    if (created.ok) return reply(200, { ok: true }, origin);

    // Existing subscriber: add them to the group, leave their details alone.
    if ([400, 409, 422].includes(created.status)) {
      const added = await sender('/subscribers/groups/' + groups[0], token, {
        subscribers: [email],
        trigger_automation: true
      });
      if (added.ok) {
        const result = await added.json().catch(() => ({}));
        const missing = result?.message?.non_existing_subscribers || [];
        if (!missing.includes(email)) return reply(200, { ok: true }, origin);
      }
    }

    console.error('Sender rejected signup, status', created.status);
    return reply(502, { error: 'Signup failed' }, origin);
  } catch (err) {
    console.error('Sender request failed:', err.name);
    return reply(502, { error: 'Signup failed' }, origin);
  }
};
