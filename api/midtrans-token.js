// POST /api/midtrans-token   (Authorization: Bearer <ID token Firebase>)
// Body: { cart: [productId, ...], promoCode?: string }
// Harga & diskon dihitung di SERVER dari data produk di Firestore. Browser tidak bisa mengubah nominal.
const S = require('./_lib/server');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  if (!process.env.MIDTRANS_SERVER_KEY || !process.env.FIREBASE_SERVICE_ACCOUNT) {
    return res.status(500).json({ error: 'Konfigurasi server belum lengkap (MIDTRANS_SERVER_KEY / FIREBASE_SERVICE_ACCOUNT).' });
  }
  const user = await S.authUser(req);
  if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu untuk membayar.' });
  if (S.limited('tok:' + user.email, 10)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });

  try {
    const body = S.readBody(req);
    const ids = Array.from(new Set((Array.isArray(body.cart) ? body.cart : []).map((x) => String(x)).filter(Boolean))).slice(0, 30);
    if (!ids.length) return res.status(400).json({ error: 'Keranjang kosong.' });

    const [userSnap, ...pSnaps] = await Promise.all([
      S.col('sn_users').doc(user.email).get(),
      ...ids.map((id) => S.col('sn_products').doc(id).get())
    ]);
    const userData = userSnap.exists ? userSnap.data() : {};
    const owned = new Set((userData.purchasedIds || []).map(String));

    const items = [];
    for (let i = 0; i < ids.length; i++) {
      const s = pSnaps[i];
      if (!s.exists) return res.status(400).json({ error: 'Salah satu produk tidak ditemukan di server. Muat ulang halaman.' });
      const p = s.data();
      if (owned.has(ids[i])) return res.status(400).json({ error: `"${p.title || ids[i]}" sudah kamu miliki.` });
      const price = Math.round(Number(p.price || 0));
      if (!(price > 0)) return res.status(400).json({ error: `Harga "${p.title || ids[i]}" tidak valid.` });
      items.push({ productId: ids[i], title: String(p.title || 'Catatan StudyNotes'), price, sellerEmail: String(p.authorEmail || 'bunga.tutor@gmail.com').toLowerCase() });
    }

    const subtotal = items.reduce((a, it) => a + it.price, 0);
    const promoDiscount = String(body.promoCode || '').trim().toUpperCase() === 'UTBK2027' ? Math.round(subtotal * 0.15) : 0;
    const refActive = Boolean(userData.referralDiscountActive) && !userData.referralDiscountUsed;
    const refDiscount = refActive ? Math.round((subtotal - promoDiscount) * 0.05) : 0;
    const serviceFee = 1000;

    const itemDetails = items.map((it) => ({ id: it.productId.slice(0, 50), price: it.price, quantity: 1, name: it.title.slice(0, 50) }));
    if (promoDiscount > 0) itemDetails.push({ id: 'PROMO-UTBK2027', price: -promoDiscount, quantity: 1, name: 'Promo UTBK2027 (15%)' });
    if (refDiscount > 0) itemDetails.push({ id: 'REFERRAL-5', price: -refDiscount, quantity: 1, name: 'Diskon Referral 5%' });
    itemDetails.push({ id: 'SERVICE-FEE', price: serviceFee, quantity: 1, name: 'Biaya Layanan Platform' });
    const gross = itemDetails.reduce((a, d) => a + d.price * d.quantity, 0);
    if (!(gross > 0)) return res.status(400).json({ error: 'Total pembayaran tidak valid.' });

    const orderId = 'SN-' + Date.now() + '-' + S.crypto.randomBytes(2).toString('hex').toUpperCase();
    const buyerName = String(userData.name || user.email.split('@')[0]).slice(0, 50);

    const r = await fetch(S.snapBase() + '/snap/v1/transactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: S.basicAuth() },
      body: JSON.stringify({
        transaction_details: { order_id: orderId, gross_amount: gross },
        item_details: itemDetails,
        customer_details: { first_name: buyerName, email: user.email },
        credit_card: { secure: true }
      })
    });
    const mt = await r.json().catch(() => ({}));
    if (!r.ok || !mt.token) {
      console.error('Midtrans snap error', r.status, JSON.stringify(mt).slice(0, 300));
      return res.status(502).json({ error: 'Gagal membuat transaksi Midtrans.' });
    }

    // Catatan tepercaya (hanya server yang bisa membaca/menulis). Dipakai untuk memproses pesanan setelah lunas.
    await S.db().collection('private_checkouts').doc(orderId).set({
      orderId, buyerEmail: user.email, buyerName, items, subtotal, promoDiscount, refDiscount, serviceFee,
      usedReferral: refDiscount > 0, gross, status: 'pending', createdAtMs: Date.now()
    });

    return res.status(200).json({ token: mt.token, orderId });
  } catch (e) {
    console.error('midtrans-token error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
