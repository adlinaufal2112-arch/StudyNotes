// POST /api/push-send { kind: 'chat' | 'room', id, text }  (Authorization: Bearer <ID token>)
// Server memastikan pengirim memang peserta percakapan, lalu mengirim push ke peserta lain.
const S = require('./_lib/server');
const P = require('./_lib/push');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const user = await S.authUser(req);
  if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu.' });
  try {
    const body = S.readBody(req);
    // Kejadian non-chat (pesanan, pencairan, ulasan, dll) ditangani di _lib/events.js (batas 12 fungsi di Vercel Hobby).
    if (['order', 'withdraw', 'withdraw_result', 'review', 'product', 'request'].includes(String(body.kind || ''))) {
      return await require('./_lib/events')(req, res, user, body);
    }
    if (S.limited('psend:' + user.email, 40)) return res.status(429).json({ error: 'Terlalu banyak pesan.' });
    const kind = String(body.kind || '');
    const id = String(body.id || '').slice(0, 200);
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 110);
    if (!['chat', 'room'].includes(kind) || !id || !text) return res.status(400).json({ error: 'Permintaan tidak valid.' });

    const uSnap = await S.col('sn_users').doc(user.email).get();
    const senderName = String((uSnap.exists && uSnap.data().name) || user.email.split('@')[0]).slice(0, 40);

    let recipients = [];
    let title = senderName;
    let ctx = '';
    if (kind === 'chat') {
      const snap = await S.col('sn_chats').doc(id).get();
      if (!snap.exists) return res.status(404).json({ error: 'Percakapan tidak ditemukan.' });
      const t = snap.data();
      const buyer = String(t.buyerEmail || '').toLowerCase();
      const seller = String(t.sellerEmail || '').toLowerCase();
      if (user.email !== buyer && user.email !== seller) return res.status(403).json({ error: 'Bukan peserta percakapan.' });
      recipients = [user.email === buyer ? seller : buyer];
      ctx = 'chat:' + id;
      if (t.productTitle) title = senderName + ' • ' + String(t.productTitle).slice(0, 40);
    } else {
      const snap = await S.col('sn_study_rooms').doc(id).get();
      if (!snap.exists) return res.status(404).json({ error: 'Grup tidak ditemukan.' });
      const r = snap.data();
      const members = (r.members || []).map((m) => String((m && m.email) || '').toLowerCase()).filter(Boolean);
      if (!members.includes(user.email)) return res.status(403).json({ error: 'Bukan anggota grup.' });
      recipients = members.filter((e) => e !== user.email);
      ctx = 'room:' + id;
      title = String(r.name || 'Grup Belajar').slice(0, 40);
    }
    recipients = recipients.filter((e) => e && e !== user.email);
    if (!recipients.length) return res.status(200).json({ ok: true, sent: 0 });

    const out = await P.sendToEmails(recipients, {
      title,
      body: kind === 'room' ? senderName + ': ' + text : text,
      tag: ctx,
      context: ctx,
      url: '/?open=' + encodeURIComponent(ctx)
    });
    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    console.error('push-send error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
