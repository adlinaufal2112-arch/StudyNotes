// Like dan komentar untuk KNOWLEDGE. Dipanggil dari api/midtrans-token.js (body: { knowledge: 'like' | 'comments' | 'comment' | 'comment_delete', ... }).
// Folder _lib tidak dihitung sebagai Serverless Function di Vercel (batas 12 fungsi Hobby), jadi tidak perlu file API baru.
//   like            { id, like?: boolean }   suka / batal suka (idempoten bila "like" diisi). Daftar uid disimpan di sn_knowledge/<id>.likedBy
//   comments        { id }                   daftar komentar satu postingan
//   comment         { id, text }             tambah komentar (maks 500 karakter)
//   comment_delete  { id, cid }              hapus komentar (pemilik komentar atau admin)
// Komentar disimpan di koleksi sn_knowledge_comments (HANYA server yang bisa baca/tulis, firestore.rules tidak perlu diubah).
// Semua aksi khusus member Premium aktif dan admin. Email dan uid penulis komentar tidak pernah dikirim ke browser.
const S = require('./server');

const KN = 'sn_knowledge';
const CM = 'sn_knowledge_comments';
const MAX_LIKES = 3000;      // batas uid per postingan (dokumen Firestore maksimal 1 MiB)
const MAX_TEXT = 500;
const MAX_PER_NEWS = 500;    // batas komentar per postingan
const MAX_PER_USER = 15;     // batas komentar satu akun per postingan
const bad = (msg, status) => { const e = new Error(msg); e.status = status || 400; return e; };
const lc = (v) => String(v || '').trim().toLowerCase();
const inc = (n) => S.admin.firestore.FieldValue.increment(n);

async function who(user) {
  const snap = await S.col('sn_users').doc(lc(user.email)).get();
  const u = snap.exists ? snap.data() : {};
  const admin = user.isAdmin === true || u.role === 'admin';
  const premium = admin || Number(u.premiumUntil || 0) > Date.now();
  return { u, admin, premium };
}
function liveNews(snap) {
  if (!snap.exists) throw bad('Postingan tidak ditemukan.', 404);
  const d = snap.data();
  if (d.deleted || Number(d.expiresAt || 0) <= Date.now()) throw bad('Postingan sudah tidak tayang.', 410);
  return d;
}
const pub = (c, me, admin) => ({ id: c.id, name: c.name, text: c.text, at: c.createdAt, admin: !!c.byAdmin, mine: c.email === me, canDelete: admin || c.email === me });

module.exports = async function handle(user, body, res) {
  try {
    const act = String(body.knowledge || '');
    const id = String(body.id || '').slice(0, 100);
    const me = lc(user.email);
    if (!id) throw bad('ID postingan kosong.');
    const ctx = await who(user);
    if (!ctx.premium) return res.status(403).json({ error: 'Fitur ini khusus member Premium.' });
    const nref = S.col(KN).doc(id);

    if (act === 'like') {
      if (S.limited('knl:' + me, 40)) return res.status(429).json({ error: 'Terlalu cepat. Coba lagi sebentar.' });
      const out = await S.db().runTransaction(async (t) => {
        const snap = await t.get(nref);
        const d = liveNews(snap);
        const by = Array.isArray(d.likedBy) ? d.likedBy : [];
        const has = by.includes(user.uid);
        const want = typeof body.like === 'boolean' ? body.like : !has;
        let next = by;
        if (want && !has) { if (by.length >= MAX_LIKES) throw bad('Postingan ini sudah mencapai batas suka.'); next = by.concat(user.uid); }
        else if (!want && has) next = by.filter((x) => x !== user.uid);
        if (next !== by) t.update(nref, { likedBy: next, likeCount: next.length });
        return { liked: want, likeCount: next.length };
      });
      return res.status(200).json(Object.assign({ ok: true }, out));
    }

    if (act === 'comments') {
      if (S.limited('knr:' + me, 60)) return res.status(429).json({ error: 'Terlalu cepat. Coba lagi sebentar.' });
      liveNews(await nref.get());
      const snap = await S.col(CM).where('newsId', '==', id).limit(300).get();
      const comments = snap.docs.map((d) => d.data()).sort((a, b) => a.createdAt - b.createdAt).map((c) => pub(c, me, ctx.admin));
      return res.status(200).json({ ok: true, comments });
    }

    if (act === 'comment') {
      if (S.limited('knc:' + me, 5)) return res.status(429).json({ error: 'Terlalu banyak komentar. Tunggu semenit lalu coba lagi.' });
      const text = String(body.text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200d\ufeff]/g, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);
      if (!text) throw bad('Komentar masih kosong.');
      const mine = await S.col(CM).where('newsId', '==', id).where('uid', '==', user.uid).limit(MAX_PER_USER + 1).get();
      if (mine.size >= MAX_PER_USER) throw bad('Kamu sudah mencapai batas ' + MAX_PER_USER + ' komentar di postingan ini.');
      const now = Date.now();
      const cid = 'KC-' + now.toString(36).toUpperCase() + S.crypto.randomBytes(3).toString('hex').toUpperCase();
      const name = String(ctx.u.name || me.split('@')[0]).replace(/\s+/g, ' ').trim().slice(0, 40) || 'Member';
      const doc = { id: cid, newsId: id, uid: user.uid, email: me, name, text, createdAt: now, byAdmin: ctx.admin };
      const count = await S.db().runTransaction(async (t) => {
        const snap = await t.get(nref);
        const d = liveNews(snap);
        const c = Number(d.commentCount || 0);
        if (c >= MAX_PER_NEWS) throw bad('Kolom komentar postingan ini sudah penuh.');
        t.set(S.col(CM).doc(cid), doc);
        t.update(nref, { commentCount: inc(1) });
        return c + 1;
      });
      return res.status(200).json({ ok: true, comment: pub(doc, me, ctx.admin), commentCount: count });
    }

    if (act === 'comment_delete') {
      if (S.limited('knx:' + me, 30)) return res.status(429).json({ error: 'Terlalu cepat. Coba lagi sebentar.' });
      const cid = String(body.cid || '').slice(0, 100);
      if (!cid) throw bad('ID komentar kosong.');
      const cref = S.col(CM).doc(cid);
      await S.db().runTransaction(async (t) => {
        const [cs, ns] = await Promise.all([t.get(cref), t.get(nref)]);
        if (!cs.exists) throw bad('Komentar tidak ditemukan.', 404);
        const c = cs.data();
        if (c.newsId !== id) throw bad('Komentar tidak cocok dengan postingan.');
        if (!ctx.admin && c.email !== me) throw bad('Kamu tidak bisa menghapus komentar ini.', 403);
        t.delete(cref);
        if (ns.exists && Number(ns.data().commentCount || 0) > 0) t.update(nref, { commentCount: inc(-1) });
      });
      return res.status(200).json({ ok: true });
    }

    throw bad('Aksi tidak dikenal.');
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    console.error('knreact error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
