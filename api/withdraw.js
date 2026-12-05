// POST /api/withdraw  { method, account, amount }  (Authorization: Bearer <ID token>)
// Saldo dihitung di SERVER dari pesanan & pencairan sebelumnya, lalu pengajuan dicatat secara atomik.
const S = require('./_lib/server');
const MIN_WITHDRAW = 10000;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const user = await S.authUser(req);
  if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu.' });
  if (S.limited('wd:' + user.email, 5)) return res.status(429).json({ error: 'Terlalu banyak percobaan.' });

  try {
    const body = S.readBody(req);
    const method = String(body.method || '').trim().slice(0, 30);
    const account = String(body.account || '').trim().slice(0, 60);
    const amount = Math.round(Number(body.amount));
    if (!method || !account) return res.status(400).json({ error: 'Metode dan nomor rekening wajib diisi.' });
    if (!Number.isFinite(amount) || amount < MIN_WITHDRAW) return res.status(400).json({ error: 'Minimum pencairan Rp 10.000.' });

    const uSnap = await S.col('sn_users').doc(user.email).get();
    const u = uSnap.exists ? uSnap.data() : {};
    if (!user.isAdmin && u.role !== 'seller') return res.status(403).json({ error: 'Hanya akun seller yang bisa mencairkan dana.' });

    const wdId = 'WD-' + Date.now();
    const result = await S.db().runTransaction(async (t) => {
      const [oSnap, wSnap] = await Promise.all([
        t.get(S.col('sn_orders').where('sellerEmail', '==', user.email)),
        t.get(S.col('sn_withdrawals').where('sellerEmail', '==', user.email))
      ]);
      const totalNet = oSnap.docs.reduce((a, d) => a + Number(d.data().sellerNetAmount || 0), 0);
      // Pengajuan yang DITOLAK admin tidak dihitung, jadi saldonya otomatis kembali ke seller.
      const withdrawn = wSnap.docs.reduce((a, d) => a + (d.data().status === 'rejected' ? 0 : Number(d.data().amount || 0)), 0);
      const available = Math.max(0, totalNet - withdrawn);
      if (amount > available) return { ok: false, available };
      const now = Date.now();
      t.set(S.col('sn_withdrawals').doc(wdId), {
        id: wdId, sellerEmail: user.email, sellerName: String(u.name || user.email), method, account, amount,
        createdAt: new Date(now).toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Jakarta' }),
        createdAtMs: now,
        status: 'pending'
      });
      return { ok: true, available: available - amount };
    });
    if (!result.ok) return res.status(400).json({ error: 'Nominal pencairan melebihi saldo dompet tersedia.', available: result.available });
    return res.status(200).json({ ok: true, id: wdId, available: result.available });
  } catch (e) {
    console.error('withdraw error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
