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

module.exports = { webpush, subId, subsCol, sendToEmails };
