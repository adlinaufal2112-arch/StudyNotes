// Pengiriman Web Push (VAPID). Kunci ada di env Vercel: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT.
const S = require('./server');

let wp = null;
function webpush() {
  if (wp) return wp;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return null;
  wp = require('web-push');
  wp.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@studynotes.id', pub, priv);
  return wp;
}

function subId(endpoint) {
  return S.crypto.createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 40);
}
const subsCol = () => S.db().collection('private_push_subs');

// Kirim payload ke semua perangkat milik daftar email. Langganan yang sudah mati (404/410) dihapus.
async function sendToEmails(emails, payload) {
  const lib = webpush();
  if (!lib) return { sent: 0, skipped: 'vapid_not_configured' };
  const uniq = Array.from(new Set((emails || []).map((e) => String(e || '').toLowerCase()).filter(Boolean))).slice(0, 50);
  let sent = 0;
  const body = JSON.stringify(payload);
  for (const email of uniq) {
    const snap = await subsCol().where('email', '==', email).get();
    await Promise.all(snap.docs.map(async (d) => {
      try {
        await lib.sendNotification(d.data().subscription, body, { TTL: 3600, urgency: 'high' });
        sent += 1;
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await d.ref.delete(); } catch (x) {} }
        else console.warn('push error', e && e.statusCode, e && e.body);
      }
    }));
  }
  return { sent };
}

// ---------- Notifikasi kejadian (pembelian, pencairan, ulasan, dll) ----------

// Semua admin: dari env ADMIN_EMAILS, daftar di server.js (jika ada), dan pengguna ber-role admin.
async function adminEmails() {
  const set = new Set();
  String(process.env.ADMIN_EMAILS || '').split(',').forEach((e) => { e = e.trim().toLowerCase(); if (e) set.add(e); });
  [S.ADMIN_EMAILS, S.adminEmails].forEach((l) => {
    if (Array.isArray(l)) l.forEach((e) => { e = String(e || '').toLowerCase(); if (e) set.add(e); });
  });
  try {
    const snap = await S.col('sn_users').where('role', '==', 'admin').get();
    snap.docs.forEach((d) => { const e = String(d.data().email || d.id || '').toLowerCase(); if (e) set.add(e); });
  } catch (e) { console.warn('adminEmails query gagal', e && e.message); }
  return Array.from(set);
}

// Penanda "sudah dikirim" supaya satu kejadian tidak memunculkan notifikasi dua kali.
async function once(key) {
  const id = S.crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40);
  try {
    await S.db().collection('private_push_events').doc(id).create({ key: String(key).slice(0, 200), atMs: Date.now() });
    return true;
  } catch (e) {
    const dup = e && (e.code === 6 || /ALREADY_EXISTS/i.test(String(e.message || '')));
    if (dup) return false;
    console.warn('push once error', e && e.message);
    return true;
  }
}

function rupiah(n) {
  return 'Rp ' + String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// ctx: penanda halaman yang dibuka saat notifikasi diklik, mis. 'evt:orders'.
function eventPayload(title, body, ctx) {
  return {
    kind: 'event',
    title: String(title).slice(0, 80),
    body: String(body).slice(0, 140),
    tag: ctx,
    context: ctx,
    url: '/?open=' + encodeURIComponent(ctx)
  };
}

module.exports = { webpush, subId, subsCol, sendToEmails, adminEmails, once, rupiah, eventPayload };
