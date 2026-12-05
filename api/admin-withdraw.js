// POST /api/admin-withdraw  { id, action: 'paid' | 'reject', note? }  (Authorization: Bearer <ID token admin>)
// Hanya admin. 'paid' = tandai sudah ditransfer. 'reject' = tolak; saldo seller kembali otomatis
// karena pengajuan berstatus 'rejected' tidak lagi dihitung sebagai dana yang sudah ditarik.
const S = require('./_lib/server');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const user = await S.authUser(req);
  if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu.' });
  if (!user.isAdmin) return res.status(403).json({ error: 'Hanya admin.' });
  if (S.limited('awd:' + user.email, 30)) return res.status(429).json({ error: 'Terlalu banyak percobaan.' });

  try {
    const body = S.readBody(req);
    const id = String(body.id || '').trim().slice(0, 60);
    const action = String(body.action || '').trim();
    const note = String(body.note || '').trim().slice(0, 200);
    if (!id || !['paid', 'reject'].includes(action)) return res.status(400).json({ error: 'Permintaan tidak valid.' });

    const ref = S.col('sn_withdrawals').doc(id);
    const result = await S.db().runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) return { code: 404, error: 'Pengajuan tidak ditemukan.' };
      const w = snap.data();
      const cur = w.status || 'pending';
      if (cur !== 'pending') return { code: 409, error: 'Pengajuan ini sudah diproses (' + cur + ').' };
      const now = Date.now();
      t.update(ref, {
        status: action === 'paid' ? 'paid' : 'rejected',
        processedBy: user.email,
        processedAtMs: now,
        processedAt: S.formatTimestampIndo ? S.formatTimestampIndo(now) : String(now),
        adminNote: note
      });
      return { code: 200, ok: true, status: action === 'paid' ? 'paid' : 'rejected' };
    });
    if (result.code !== 200) return res.status(result.code).json({ error: result.error });
    return res.status(200).json({ ok: true, id, status: result.status });
  } catch (e) {
    console.error('admin-withdraw error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
