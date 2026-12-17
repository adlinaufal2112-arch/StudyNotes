  // Webhook Midtrans (Payment Notification URL): https://DOMAIN-KAMU/api/midtrans-notification
// Daftarkan di Dashboard Midtrans > Settings > Payment > Payment Notification URL (Sandbox dan Production terpisah).
// Keaslian pembayaran dipastikan dengan menanyakan status langsung ke Midtrans memakai Server Key kita,
// bukan dari isi notifikasi. Tanda tangan (signature_key) hanya dicatat di log untuk diagnosis.
const S = require('./_lib/server');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).end();
  const serverKey = String(process.env.MIDTRANS_SERVER_KEY || '').trim();
  const n = S.readBody(req);
  if (!serverKey || !n || !n.order_id) return res.status(400).json({ error: 'Bad request' });

  // Catatan diagnosis (tanpa membocorkan kunci): hanya mode, panjang, dan 8 huruf awal hash.
  try {
    const expected = S.crypto.createHash('sha512')
      .update(String(n.order_id) + String(n.status_code) + String(n.gross_amount) + serverKey).digest('hex');
    if (expected !== n.signature_key) {
      console.warn('midtrans signature tidak cocok', {
        orderId: String(n.order_id),
        keyMode: serverKey.startsWith('SB-') ? 'sandbox' : 'bukan-sandbox',
        keyLength: serverKey.length,
        envProduction: S.isProd(),
        got: String(n.signature_key || '').slice(0, 8),
        expected: expected.slice(0, 8)
      });
    }
  } catch (e) { /* abaikan */ }

  try {
    const orderId = String(n.order_id);
    if (orderId.startsWith('PREM-')) {
      const result = await require('./_lib/premium').settle(orderId);
      return res.status(200).json({ ok: true, status: result.status });
    }
    const ckRef = S.db().collection('private_checkouts').doc(orderId);
    const ckSnap = await ckRef.get();
    if (!ckSnap.exists) return res.status(200).json({ ok: true, ignored: 'unknown_order' });
    const ck = ckSnap.data();
    if (ck.status === 'paid') return res.status(200).json({ ok: true, already: true });

    // Jangan percaya isi notifikasi mentah: tanya langsung ke Midtrans.
    const { httpStatus, data } = await S.midtransStatus(orderId);
    if (httpStatus === 401) {
      console.error('Midtrans menolak Server Key (401). Cek MIDTRANS_SERVER_KEY dan MIDTRANS_IS_PRODUCTION: kunci harus Server Key mode yang sama.');
      return res.status(500).json({ error: 'Server Key ditolak Midtrans' });
    }
    const cls = S.classifyStatus(data);
    if (cls === 'paid') {
      if (Math.round(parseFloat(data.gross_amount)) !== Number(ck.gross)) {
        console.error('Nominal tidak cocok', orderId, data.gross_amount, ck.gross);
        return res.status(200).json({ ok: true, ignored: 'amount_mismatch' });
      }
      const r = await S.fulfillOrder(orderId, 'Midtrans (' + (data.payment_type || 'online') + ' • ' + orderId + ')');
      if (r && !r.already) {
        // Notifikasi "Pesanan baru" ke seller dan admin. Kegagalan push tidak boleh menggagalkan webhook.
        try { await require('./_lib/events').notifyOrderPaid(orderId, r.ck); } catch (e) { console.warn('push order gagal', e && e.message); }
      }
    } else if (cls === 'failed') {
      await ckRef.update({ status: 'failed', failedAt: Date.now() });
    }
    return res.status(200).json({ ok: true, status: cls });
  } catch (e) {
    console.error('midtrans-notification error', e);
    return res.status(500).json({ error: 'Server error' }); // Midtrans akan mencoba lagi
  }
};
