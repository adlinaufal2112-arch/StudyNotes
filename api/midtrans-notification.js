// Webhook Midtrans (Payment Notification URL): https://DOMAIN-KAMU/api/midtrans-notification
// Daftarkan di Dashboard Midtrans > Settings > Configuration > Payment Notification URL.
// Memverifikasi tanda tangan, mengecek status asli ke Midtrans, lalu memproses pesanan lunas di Firestore.
const S = require('./_lib/server');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).end();
  const serverKey = process.env.MIDTRANS_SERVER_KEY;
  const n = S.readBody(req);
  if (!serverKey || !n || !n.order_id) return res.status(400).json({ error: 'Bad request' });

  const expected = S.crypto.createHash('sha512')
    .update(String(n.order_id) + String(n.status_code) + String(n.gross_amount) + serverKey).digest('hex');
  if (expected !== n.signature_key) return res.status(403).json({ error: 'Signature tidak valid' });

  try {
    const orderId = String(n.order_id);
    const ckRef = S.db().collection('private_checkouts').doc(orderId);
    const ckSnap = await ckRef.get();
    if (!ckSnap.exists) return res.status(200).json({ ok: true, ignored: 'unknown_order' });
    const ck = ckSnap.data();
    if (ck.status === 'paid') return res.status(200).json({ ok: true, already: true });

    // Jangan percaya isi notifikasi mentah: tanya langsung ke Midtrans.
    const { data } = await S.midtransStatus(orderId);
    const cls = S.classifyStatus(data);
    if (cls === 'paid') {
      if (Math.round(parseFloat(data.gross_amount)) !== Number(ck.gross)) {
        console.error('Nominal tidak cocok', orderId, data.gross_amount, ck.gross);
        return res.status(200).json({ ok: true, ignored: 'amount_mismatch' });
      }
      await S.fulfillOrder(orderId, 'Midtrans (' + (data.payment_type || 'online') + ' • ' + orderId + ')');
    } else if (cls === 'failed') {
      await ckRef.update({ status: 'failed', failedAt: Date.now() });
    }
    return res.status(200).json({ ok: true, status: cls });
  } catch (e) {
    console.error('midtrans-notification error', e);
    return res.status(500).json({ error: 'Server error' }); // Midtrans akan mencoba lagi
  }
};
