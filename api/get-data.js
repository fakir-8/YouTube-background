/**
 * POST /api/get-data
 *
 * Server-side proxy for the portfolio contact form.
 * The Google Apps Script web-app URL lives in the GOOGLE_SCRIPT_URL
 * environment variable (Vercel project settings) and is never sent to
 * the browser or committed to the repository.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PER_WINDOW = 5;
const hits = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_WINDOW) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.set(ip, list);
  // Keep the in-memory map small on warm instances.
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (!times.length || now - times[times.length - 1] > WINDOW_MS) hits.delete(key);
    }
  }
  return false;
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  // Remove control characters (except \n and \t) and cap the length.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function singleLine(value, max) {
  return clean(value, max).replace(/[\r\n]+/g, ' ');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }

  const googleUrl = process.env.GOOGLE_SCRIPT_URL;
  if (!googleUrl) {
    console.error('Contact form: GOOGLE_SCRIPT_URL is not configured.');
    return res.status(500).json({ success: false, error: 'Email service is not configured.' });
  }

  // Only accept requests that come from this site.
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = '';
    }
    const allowedHosts = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean);
    if (!originHost || !allowedHosts.includes(originHost)) {
      return res.status(403).json({ success: false, error: 'Forbidden.' });
    }
  }

  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown')
    .split(',')[0]
    .trim();
  if (isRateLimited(ip)) {
    return res.status(429).json({ success: false, error: 'Too many messages. Please try again later.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = null;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ success: false, error: 'Invalid request.' });
  }

  // Honeypot: real visitors never see or fill this field.
  if (typeof body.company === 'string' && body.company.trim() !== '') {
    return res.status(200).json({ success: true });
  }

  const subject = singleLine(body.subject, 120);
  const email = singleLine(body.email, 254).toLowerCase();
  const message = clean(body.message, 4000);

  if (subject.length < 2 || !EMAIL_RE.test(email) || message.length < 5) {
    return res.status(400).json({ success: false, error: 'Please check the form and try again.' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const upstream = await fetch(googleUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, email, message }),
      redirect: 'follow',
      signal: controller.signal,
    });
    // Drain the response. Apps Script answers with a redirect / confirmation page.
    await upstream.text().catch(() => '');

    if (!upstream.ok) {
      console.error('Contact form: Apps Script responded with status', upstream.status);
      return res.status(502).json({ success: false, error: 'Could not send your message right now.' });
    }
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('Contact form: failed to reach Apps Script:', (error && error.name) || 'error');
    return res.status(502).json({ success: false, error: 'Could not send your message right now.' });
  } finally {
    clearTimeout(timer);
  }
}
