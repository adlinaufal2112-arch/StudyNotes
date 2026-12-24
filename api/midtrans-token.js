// POST /api/midtrans-token   (Authorization: Bearer <ID token Firebase>)
// Body: { cart: [productId, ...], promoCode?: string }
// Harga & diskon dihitung di SERVER dari data produk di Firestore. Browser tidak bisa mengubah nominal.
// Versi ini: (1) log + pesan error per TAHAP, (2) batas waktu tiap panggilan luar,
// (3) promo UTBK2027 hanya berlaku untuk produk level 'UTBK'.
const S = require('./_lib/server');
const P = require('./_lib/premium');
const T = require('./_lib/tryout');
const K = require('./_lib/knreact');

// Batalkan bila satu panggilan macet terlalu lama, supaya penyebabnya terlihat jelas.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Timeout ' + ms + 'ms pada tahap: ' + label);
      err.code = 'step-timeout';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  if (!process.env.MIDTRANS_SERVER_KEY || !process.env.FIREBASE_SERVICE_ACCOUNT) {
    return res.status(500).json({ error: 'Konfigurasi server belum lengkap (MIDTRANS_SERVER_KEY / FIREBASE_SERVICE_ACCOUNT).' });
  }

  const t0 = Date.now();
  let step = 'auth';
  const lap = (name) => { step = name; console.log('[midtrans-token] tahap=' + name + ' t=' + (Date.now() - t0) + 'ms'); };

  try {
    // Cek keaslian sertifikat TryOut: publik (tanpa login), dibatasi per IP. Isinya tidak memuat email atau akun Instagram.
    const pub = S.readBody(req);
    if (String(pub.tryout || '') === 'certverify') {
      if (S.limited('certverify:' + S.clientIp(req), 15)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });
      return await withTimeout(T.certVerify(pub, res), 20000, 'tryout-certverify');
    }
    lap('auth');
    const user = await withTimeout(S.authUser(req), 15000, 'auth');
    if (!user || user.anonymous || !user.email) return res.status(401).json({ error: 'Silakan masuk dulu untuk membayar.' });
    // Cek status order Premium (cadangan bila webhook terlambat). Batasnya dipisah karena dipanggil berulang.
    const premiumOrderId = String(S.readBody(req).premiumOrderId || '');
    if (premiumOrderId.startsWith('PREM-')) {
      lap('premium-cek');
      if (S.limited('premchk:' + user.email, 60)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });
      return await P.check(user, premiumOrderId, res);
    }
    const coinOrderId = String(S.readBody(req).coinOrderId || '');
    if (coinOrderId.startsWith('PREM-COIN-')) {
      lap('coin-cek');
      if (S.limited('coinchk:' + user.email, 60)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });
      return await P.checkCoin(user, coinOrderId, res);
    }
    // TryOut bertenggat (kirim jawaban, hasil IRT, ringkasan admin). Logika ada di _lib/tryout.js.
    const tryoutAction = String(S.readBody(req).tryout || '');
    if (tryoutAction) {
      lap('tryout-' + tryoutAction);
      if (S.limited('tryout:' + user.email, 60)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });
      const tb = S.readBody(req);
      if (tryoutAction === 'ig') return await withTimeout(T.saveIg(user, tb, res), 20000, 'tryout-ig');
      if (tryoutAction === 'iglist') return await withTimeout(T.igList(user, tb, res), 55000, 'tryout-iglist');
      if (tryoutAction === 'igapprove') return await withTimeout(T.igApprove(user, tb, res), 55000, 'tryout-igapprove');
      if (tryoutAction === 'unlock') return await withTimeout(T.unlock(user, tb, res), 55000, 'tryout-unlock');
      if (tryoutAction === 'submit') return await withTimeout(T.submit(user, tb, res), 25000, 'tryout-submit');
      if (tryoutAction === 'result') return await withTimeout(T.myResult(user, tb, res), 55000, 'tryout-result');
      if (tryoutAction === 'myscores') return await withTimeout(T.myScores(user, tb, res), 30000, 'tryout-myscores');
      if (tryoutAction === 'cert') return await withTimeout(T.cert(user, tb, res), 55000, 'tryout-cert');
      if (tryoutAction === 'board') return await withTimeout(T.board(user, tb, res), 55000, 'tryout-board');
      if (tryoutAction === 'admin') return await withTimeout(T.adminSummary(user, tb, res), 55000, 'tryout-admin');
      return res.status(400).json({ error: 'Aksi TryOut tidak dikenal.' });
    }
    // KNOWLEDGE: like dan komentar (khusus member Premium). Logika ada di _lib/knreact.js.
    const knAction = String(S.readBody(req).knowledge || '');
    if (knAction) {
      lap('knowledge-' + knAction);
      return await withTimeout(K(user, S.readBody(req), res), 20000, 'knowledge-' + knAction);
    }
    if (S.limited('tok:' + user.email, 10)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi sebentar.' });

    const body = S.readBody(req);
    if (body.coinQty !== undefined) { lap('coin'); return await withTimeout(P.createCoinTransaction(user, body.coinQty, res), 30000, 'coin'); }
    if (body.planId) { lap('premium'); return await withTimeout(P.createTransaction(user, body.planId, res), 30000, 'premium'); }
    const ids = Array.from(new Set((Array.isArray(body.cart) ? body.cart : []).map((x) => String(x)).filter(Boolean))).slice(0, 30);
    if (!ids.length) return res.status(400).json({ error: 'Keranjang kosong.' });

    lap('firestore-baca');
    const [userSnap, ...pSnaps] = await withTimeout(Promise.all([
      S.col('sn_users').doc(user.email).get(),
      ...ids.map((id) => S.col('sn_products').doc(id).get())
    ]), 20000, 'firestore-baca');
    const userData = userSnap.exists ? userSnap.data() : {};
    const owned = new Set((userData.purchasedIds || []).map(String));

    lap('hitung-harga');
    const items = [];
    let promoEligible = 0; // subtotal produk yang boleh kena promo (khusus level UTBK)
    for (let i = 0; i < ids.length; i++) {
      const s = pSnaps[i];
      if (!s.exists) return res.status(400).json({ error: 'Salah satu produk tidak ditemukan di server. Muat ulang halaman.' });
      const p = s.data();
      if (owned.has(ids[i])) return res.status(400).json({ error: `"${p.title || ids[i]}" sudah kamu miliki.` });
      const price = Math.round(Number(p.price || 0));
      if (!(price > 0)) return res.status(400).json({ error: `Harga "${p.title || ids[i]}" tidak valid.` });
      if (String(p.level || '') === 'UTBK') promoEligible += price;
      items.push({ productId: ids[i], title: String(p.title || 'Catatan StudyNotes'), price, sellerEmail: String(p.authorEmail || 'bunga.tutor@gmail.com').toLowerCase() });
    }

    const subtotal = items.reduce((a, it) => a + it.price, 0);
    const promoCode = String(body.promoCode || '').trim().toUpperCase();
    // Diskon 15% hanya dari produk UTBK. Jika tidak ada produk UTBK, diskon 0.
    const promoDiscount = promoCode === 'UTBK2027' ? Math.round(promoEligible * 0.15) : 0;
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

    lap('midtrans');
    const r = await fetch(S.snapBase() + '/snap/v1/transactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: S.basicAuth() },
      body: JSON.stringify({
        transaction_details: { order_id: orderId, gross_amount: gross },
        item_details: itemDetails,
        customer_details: { first_name: buyerName, email: user.email },
        credit_card: { secure: true }
      }),
      signal: AbortSignal.timeout(20000)
    });
    const mt = await r.json().catch(() => ({}));
    if (!r.ok || !mt.token) {
      console.error('Midtrans snap error', r.status, JSON.stringify(mt).slice(0, 300));
      return res.status(502).json({ error: 'Gagal membuat transaksi Midtrans (kode ' + r.status + '). Cek MIDTRANS_SERVER_KEY (harus Server Key sandbox).' });
    }

    // Catatan tepercaya (hanya server yang bisa membaca/menulis). Dipakai untuk memproses pesanan setelah lunas.
    lap('firestore-tulis');
    await withTimeout(S.db().collection('private_checkouts').doc(orderId).set({
      orderId, buyerEmail: user.email, buyerName, items, subtotal, promoDiscount, refDiscount, serviceFee,
      usedReferral: refDiscount > 0, gross, status: 'pending', createdAtMs: Date.now()
    }), 20000, 'firestore-tulis');

    lap('selesai');
    return res.status(200).json({ token: mt.token, orderId });
  } catch (e) {
    console.error('[midtrans-token] GAGAL di tahap=' + step + ' setelah ' + (Date.now() - t0) + 'ms',
      'code=' + (e && e.code), 'name=' + (e && e.name), 'msg=' + (e && e.message));
    // "detail" hanya untuk diagnosis; boleh dihapus setelah masalah selesai.
    return res.status(500).json({
      error: 'Server error (tahap: ' + step + ')',
      detail: String((e && (e.code || e.name)) || '') + ' ' + String((e && e.message) || '').slice(0, 160)
    });
  }
};
