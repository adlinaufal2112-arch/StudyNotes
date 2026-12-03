// Webhook Midtrans (Payment Notification URL).
// Daftarkan URL ini di Dashboard Midtrans > Settings > Configuration > Payment Notification URL.
// Fungsi: memverifikasi bahwa notifikasi benar-benar dari Midtrans, lalu kamu bisa
// menyimpan status lunas ke database (mis. Firestore) di bagian TODO.
const crypto = require('crypto');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).end();
  const serverKey = process.env.MIDTRANS_SERVER_KEY;
  let n = req.body;
  try { if (typeof n === 'string') n = JSON.parse(n); } catch (e) { n = null; }
  if (!serverKey || !n) return res.status(400).json({ error: 'Bad request' });

  const expected = crypto
    .createHash('sha512')
    .update(String(n.order_id) + String(n.status_code) + String(n.gross_amount) + serverKey)
    .digest('hex');
  if (expected !== n.signature_key) return res.status(403).json({ error: 'Signature tidak valid' });

  const paid =
    (n.transaction_status === 'settlement') ||
    (n.transaction_status === 'capture' && n.fraud_status === 'accept');

  // TODO: simpan { order_id: n.order_id, paid } ke database kamu di sini.
  return res.status(200).json({ ok: true, order_id: n.order_id, paid });
};
