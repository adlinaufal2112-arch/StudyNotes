// POST /api/order-status  { orderId }  (Authorization: Bearer <ID token>)
// Dipakai browser setelah Snap selesai: cek ke Midtrans, proses bila lunas, kembalikan status.
const S = require('./_lib/server');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  const user = await S.authUser(req);
  if (!user || user.anonymous) return res.status(401).json({ error: 'Silakan masuk dulu.' });
  if (S.limited('st:' + user.email, 40)) return res.status(429).json({ error: 'Terlalu banyak permintaan.' });

  try {
    const orderId = String(S.readBody(req).orderId || '');
    if (!/^SN-\d+-[A-Z0-9]+$/.test(orderId)) return res.status(400).json({ error: 'ID pesanan tidak valid.' });
    const ckRef = S.db().collection('private_checkouts').doc(orderId);
    let ck = (await ckRef.get()).data();
    if (!ck || ck.buyerEmail !== user.email) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });

    if (ck.status !== 'paid' && ck.status !== 'failed') {
      const { data } = await S.midtransStatus(orderId);
      const cls = S.classifyStatus(data);
      if (cls === 'paid' && Math.round(parseFloat(data.gross_amount)) === Number(ck.gross)) {
        await S.fulfillOrder(orderId, 'Midtrans (' + (data.payment_type || 'online') + ' • ' + orderId + ')');
        ck = (await ckRef.get()).data();
      } else if (cls === 'failed') {
        await ckRef.update({ status: 'failed', failedAt: Date.now() });
        ck.status = 'failed';
      }
    }
    return res.status(200).json({
      status: ck.status,
      productIds: ck.status === 'paid' ? ck.items.map((i) => String(i.productId)) : [],
      paymentLabel: ck.paymentLabel || ''
    });
  } catch (e) {
    console.error('order-status error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
