// Dipanggil dari api/push-send.js (POST { kind, id? }, Authorization: Bearer <ID token>).
// Notifikasi kejadian non-chat. Server SELALU memeriksa dokumennya di Firestore (tidak percaya isi dari browser),
// lalu mengirim push ke penerima yang tepat. Tiap kejadian hanya dikirim sekali (lihat P.once).
//   order           pembeli selesai bayar      -> seller tiap produk + admin
//   withdraw        seller ajukan pencairan    -> semua admin
//   withdraw_result admin proses pencairan     -> seller yang bersangkutan
//   review          ulasan baru                -> pemilik produk
//   product         produk baru diterbitkan    -> admin
//   request         usulan materi baru         -> admin
const S = require('./server');
const P = require('./push');

const RECENT_ORDER_MS = 30 * 60 * 1000;
const RECENT_WD_MS = 10 * 60 * 1000;
const lc = (v) => String(v || '').trim().toLowerCase();
const short = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
const get = async (col, id) => {
  const snap = await S.col(col).doc(String(id)).get();
  return snap.exists ? snap.data() : null;
};

module.exports = async (req, res, user, body) => {
  const me = lc(user.email);
  if (S.limited('pevt:' + me, 60)) return res.status(429).json({ error: 'Terlalu banyak permintaan.' });

  try {
    const kind = String(body.kind || '');
    const id = String(body.id || '').slice(0, 200);
    let sent = 0;
    const send = async (emails, title, text, ctx) => {
      const list = (emails || []).filter((e) => e && e !== me);
      if (!list.length) return;
      const out = await P.sendToEmails(list, P.eventPayload(title, text, ctx));
      sent += out.sent || 0;
    };

    if (kind === 'order') {
      const snap = await S.col('sn_orders').where('buyerEmail', '==', me).get();
      const cutoff = Date.now() - RECENT_ORDER_MS;
      const bySeller = {};
      const sellers = new Set();
      let buyerName = '';
      let count = 0;
      for (const d of snap.docs) {
        const o = d.data();
        if (Number(o.createdAtMs || 0) < cutoff) continue;
        if (!(await P.once('order:' + d.id))) continue;
        const seller = lc(o.sellerEmail);
        buyerName = buyerName || short(o.buyerName, 30) || me.split('@')[0];
        count += 1;
        if (!seller) continue;
        sellers.add(seller);
        (bySeller[seller] = bySeller[seller] || []).push(o);
      }
      for (const seller of Object.keys(bySeller)) {
        const items = bySeller[seller];
        const net = items.reduce((s, o) => s + Number(o.sellerNetAmount || 0), 0);
        const first = short(items[0].productTitle || items[0].product, 50) || 'catatanmu';
        const what = items.length > 1 ? first + ' +' + (items.length - 1) + ' lainnya' : first;
        await send([seller], 'Pesanan baru 🎉', buyerName + ' membeli "' + what + '". Pendapatanmu +' + P.rupiah(net), 'evt:orders');
      }
      if (count) {
        const admins = (await P.adminEmails()).filter((e) => !sellers.has(e));
        await send(admins, 'Transaksi baru', buyerName + ' menyelesaikan ' + count + ' pembelian.', 'evt:admin-orders');
      }
    } else if (kind === 'withdraw') {
      let docs = [];
      if (id) {
        const snap = await S.col('sn_withdrawals').doc(id).get();
        if (snap.exists) docs = [snap];
      }
      if (!docs.length) docs = (await S.col('sn_withdrawals').where('sellerEmail', '==', me).get()).docs;
      const cutoff = Date.now() - RECENT_WD_MS;
      for (const d of docs) {
        const w = d.data();
        if (lc(w.sellerEmail) !== me) continue;
        if ((w.status || 'pending') !== 'pending') continue;
        if (Number(w.createdAtMs || 0) < cutoff) continue;
        if (!(await P.once('wd:' + d.id))) continue;
        const admins = (await P.adminEmails()).filter((e) => e !== me);
        const name = short(w.sellerName, 30) || me.split('@')[0];
        await send(admins, 'Pengajuan pencairan baru', name + ' mengajukan ' + P.rupiah(w.amount) + (w.method ? ' via ' + short(w.method, 20) : '') + '.', 'evt:admin-wd');
      }
    } else if (kind === 'withdraw_result') {
      const admins = await P.adminEmails();
      if (!admins.includes(me)) return res.status(403).json({ error: 'Khusus admin.' });
      const w = id ? await get('sn_withdrawals', id) : null;
      if (!w) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
      const status = String(w.status || '');
      if (status !== 'paid' && status !== 'rejected') return res.status(200).json({ ok: true, sent: 0 });
      if (await P.once('wdr:' + id + ':' + status)) {
        const seller = lc(w.sellerEmail);
        const amt = P.rupiah(w.amount);
        if (status === 'paid') await send([seller], 'Pencairan berhasil 💸', amt + ' sudah ditransfer ke rekeningmu.', 'evt:payout');
        else await send([seller], 'Pencairan ditolak', 'Pengajuan ' + amt + ' ditolak. Saldo sudah dikembalikan ke dompetmu.', 'evt:payout');
      }
    } else if (kind === 'review') {
      const r = id ? await get('sn_reviews', id) : null;
      if (!r || lc(r.buyerEmail) !== me) return res.status(404).json({ error: 'Ulasan tidak ditemukan.' });
      const p = await get('sn_products', r.productId);
      const owner = lc(p && p.authorEmail);
      if (p && owner && owner !== me && (await P.once('rev:' + id))) {
        const star = Math.max(1, Math.min(5, Number(r.rating) || 5));
        await send([owner], 'Ulasan baru ' + '★'.repeat(star), short(r.buyerName, 30) + ' di "' + short(p.title, 50) + '": ' + short(r.comment, 60), 'evt:review:' + r.productId);
      }
    } else if (kind === 'product') {
      const p = id ? await get('sn_products', id) : null;
      if (!p || lc(p.authorEmail) !== me) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
      if (await P.once('prod:' + id)) {
        const admins = (await P.adminEmails()).filter((e) => e !== me);
        await send(admins, 'Catatan baru diterbitkan', short(p.authorName, 30) + ' menerbitkan "' + short(p.title, 60) + '".', 'evt:admin-products');
      }
    } else if (kind === 'request') {
      const q = id ? await get('sn_note_requests', id) : null;
      if (!q || lc(q.requesterEmail) !== me) return res.status(404).json({ error: 'Usulan tidak ditemukan.' });
      if (await P.once('req:' + id)) {
        const admins = (await P.adminEmails()).filter((e) => e !== me);
        await send(admins, 'Usulan materi baru', short(q.title, 60) + ' (' + short(q.level, 10) + ' • ' + short(q.subject, 24) + ')', 'evt:admin-requests');
      }
    } else {
      return res.status(400).json({ error: 'Jenis tidak dikenal.' });
    }
    return res.status(200).json({ ok: true, sent });
  } catch (e) {
    console.error('push-event error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};

// Dipanggil webhook Midtrans setelah pesanan tercatat lunas (tidak bergantung pada browser pembeli).
// Memakai penanda yang sama dengan jalur 'order' di atas ('order:<id-dokumen-pesanan>'), jadi tidak ada notifikasi ganda.
module.exports.notifyOrderPaid = async function notifyOrderPaid(orderId, ck) {
  const items = (ck && ck.items) || [];
  const bySeller = {};
  let count = 0;
  for (let i = 0; i < items.length; i++) {
    if (!(await P.once('order:' + orderId + '-' + (i + 1)))) continue;
    count += 1;
    const seller = lc(items[i].sellerEmail);
    if (!seller) continue;
    (bySeller[seller] = bySeller[seller] || []).push({ title: items[i].title, net: Math.round(Number(items[i].price || 0) * 0.6) });
  }
  const buyer = short(ck && ck.buyerName, 30) || lc(ck && ck.buyerEmail).split('@')[0] || 'Pembeli';
  for (const seller of Object.keys(bySeller)) {
    const list = bySeller[seller];
    const net = list.reduce((s, x) => s + x.net, 0);
    const first = short(list[0].title, 50) || 'catatanmu';
    const what = list.length > 1 ? first + ' +' + (list.length - 1) + ' lainnya' : first;
    await P.sendToEmails([seller], P.eventPayload('Pesanan baru 🎉', buyer + ' membeli "' + what + '". Pendapatanmu +' + P.rupiah(net), 'evt:orders'));
  }
  if (count) {
    const admins = (await P.adminEmails()).filter((e) => !bySeller[e]);
    await P.sendToEmails(admins, P.eventPayload('Transaksi baru', buyer + ' menyelesaikan ' + count + ' pembelian.', 'evt:admin-orders'));
  }
};
