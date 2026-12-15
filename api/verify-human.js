// Memeriksa token "Saya bukan robot" (Cloudflare Turnstile) di server.
// Env Vercel yang dibutuhkan: TURNSTILE_SECRET_KEY
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return res.status(500).json({ ok: false, reason: 'not_configured' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const token = String(body.token || '');
  if (!token || token.length > 2048) return res.status(400).json({ ok: false });
  try {
    const form = new URLSearchParams({ secret, response: token });
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (ip) form.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const data = await r.json();
    if (data && data.success) return res.status(200).json({ ok: true });
    const codes = Array.isArray(data && data['error-codes']) ? data['error-codes'].join(',') : '';
    return res.status(403).json({ ok: false, reason: codes || 'rejected' });
  } catch (e) {
    return res.status(502).json({ ok: false });
  }
};
