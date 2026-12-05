// POST /api/push-subscribe { action: 'subscribe', subscription } | { action: 'unsubscribe', endpoint }
// (Authorization: Bearer <ID token>). Langganan disimpan di koleksi private_push_subs (tertutup untuk klien).
const S = require('./_lib/server');
const P = require('./_lib/push');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const user = await S.authUser(req);
  if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu.' });
  if (S.limited('psub:' + user.email, 20)) return res.status(429).json({ error: 'Terlalu banyak percobaan.' });
  try {
    const body = S.readBody(req);
    if (body.action === 'unsubscribe') {
      const ep = String(body.endpoint || '');
      if (!ep) return res.status(400).json({ error: 'endpoint kosong' });
      const ref = P.subsCol().doc(P.subId(ep));
      const snap = await ref.get();
      // Hanya pemilik yang boleh menghapus langganannya.
      if (snap.exists && snap.data().email === user.email) await ref.delete();
      return res.status(200).json({ ok: true });
    }
    const sub = body.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      return res.status(400).json({ error: 'Langganan tidak valid.' });
    }
    if (!/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 600) return res.status(400).json({ error: 'endpoint tidak valid' });
    await P.subsCol().doc(P.subId(sub.endpoint)).set({
      email: user.email,
      subscription: { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } },
      ua: String(req.headers['user-agent'] || '').slice(0, 160),
      createdAtMs: Date.now()
    });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('push-subscribe error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
