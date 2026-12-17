// Logika pembayaran Premium. Folder _lib tidak dihitung sebagai Serverless Function di Vercel.
const S = require('./server');

// Harus sama dengan DEFAULT_PLANS di index.html (dipakai bila admin belum membuat paket).
const DEFAULT_PLANS = [
  { id: 'PLAN-1M', name: 'Premium 1 Bulan', days: 30, price: 49000 },
  { id: 'PLAN-3M', name: 'Premium 3 Bulan', days: 90, price: 119000 },
  { id: 'PLAN-12M', name: 'Premium 12 Bulan', days: 365, price: 399000 }
];

// Koleksi terpisah dari private_checkouts supaya order Premium tidak pernah diproses sebagai pesanan produk.
const orders = () => S.db().collection('private_premium_orders');

// Harga dan durasi selalu dibaca di server, tidak pernah dari browser.
async function findPlan(planId) {
  const snap = await S.col('sn_premium_plans').get();
  const saved = snap.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter((p) => !p.deleted);
  const list = saved.length ? saved : DEFAULT_PLANS;
  return list.find((p) => String(p.id) === planId && p.active !== false) || null;
}

async function createTransaction(user, planId, res) {
  const plan = await findPlan(String(planId));
  if (!plan) return res.status(400).json({ error: 'Paket tidak tersedia. Muat ulang halaman.' });
  const price = Math.round(Number(plan.price));
  const days = Math.round(Number(plan.days));
  if (!(price >= 1000) || !(days >= 1)) return res.status(400).json({ error: 'Data paket tidak valid. Hubungi admin.' });

  const orderId = 'PREM-' + Date.now() + '-' + S.crypto.randomBytes(2).toString('hex').toUpperCase();
  const name = String(plan.name || 'StudyNotes Premium');
  const r = await fetch(S.snapBase() + '/snap/v1/transactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: S.basicAuth() },
    body: JSON.stringify({
      transaction_details: { order_id: orderId, gross_amount: price },
      item_details: [{ id: String(plan.id).slice(0, 50), price, quantity: 1, name: name.slice(0, 50) }],
      customer_details: { first_name: user.email.split('@')[0].slice(0, 50), email: user.email },
      credit_card: { secure: true }
    }),
    signal: AbortSignal.timeout(20000)
  });
  const mt = await r.json().catch(() => ({}));
  if (!r.ok || !mt.token) {
    console.error('Midtrans snap error (premium)', r.status, JSON.stringify(mt).slice(0, 300));
    return res.status(502).json({ error: 'Gagal membuat transaksi Midtrans (kode ' + r.status + ').' });
  }
  await orders().doc(orderId).set({
    orderId, buyerEmail: user.email, planId: String(plan.id), planName: name, days, gross: price,
    status: 'pending', createdAtMs: Date.now()
  });
  return res.status(200).json({ token: mt.token, orderId });
}

// COIN: harga dihitung di server. Awalan PREM- membuat webhook yang sudah ada ikut memprosesnya.
const COIN_PRICE = 2000, COIN_MAX = 500;

async function createCoinTransaction(user, coinQty, res) {
  const qty = Number(coinQty);
  if (!Number.isInteger(qty) || qty < 1 || qty > COIN_MAX) return res.status(400).json({ error: 'Jumlah COIN harus 1 sampai ' + COIN_MAX + '.' });
  const gross = qty * COIN_PRICE;
  const email = user.email.toLowerCase();
  const orderId = 'PREM-COIN-' + Date.now() + '-' + S.crypto.randomBytes(2).toString('hex').toUpperCase();
  // Disimpan sebelum memanggil Midtrans supaya pembayaran tidak pernah tanpa catatan order.
  await orders().doc(orderId).set({ orderId, type: 'coin', buyerEmail: email, coins: qty, gross, status: 'pending', createdAtMs: Date.now() });
  const r = await fetch(S.snapBase() + '/snap/v1/transactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: S.basicAuth() },
    body: JSON.stringify({
      transaction_details: { order_id: orderId, gross_amount: gross },
      item_details: [{ id: 'COIN', price: COIN_PRICE, quantity: qty, name: 'StudyNotes COIN' }],
      customer_details: { first_name: email.split('@')[0].slice(0, 50), email },
      credit_card: { secure: true }
    }),
    signal: AbortSignal.timeout(20000)
  });
  const mt = await r.json().catch(() => ({}));
  if (!r.ok || !mt.token) {
    console.error('Midtrans snap error (coin)', r.status, JSON.stringify(mt).slice(0, 300));
    return res.status(502).json({ error: 'Gagal membuat transaksi Midtrans (kode ' + r.status + ').' });
  }
  return res.status(200).json({ token: mt.token, orderId });
}

async function checkCoin(user, orderId, res) {
  const email = user.email.toLowerCase();
  const snap = await orders().doc(orderId).get();
  if (!snap.exists || snap.data().type !== 'coin' || snap.data().buyerEmail !== email) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });
  const result = await settle(orderId);
  const u = await S.col('sn_users').doc(email).get();
  return res.status(200).json(Object.assign({ coins: Number((u.exists && u.data().coins) || 0) }, result));
}

// Tanyakan status ke Midtrans lalu aktifkan Premium atau tambah COIN. Aman dipanggil berkali-kali.
async function settle(orderId) {
  const ref = orders().doc(orderId);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'unknown' };
  const order = snap.data();
  if (order.status === 'paid') return { status: 'paid' };

  const { httpStatus, data } = await S.midtransStatus(orderId);
  if (httpStatus === 401) throw new Error('Server Key ditolak Midtrans');
  const cls = S.classifyStatus(data);
  if (cls === 'failed') {
    await ref.update({ status: 'failed', failedAt: Date.now() });
    return { status: 'failed' };
  }
  if (cls !== 'paid') return { status: cls };
  if (Math.round(parseFloat(data.gross_amount)) !== Number(order.gross)) {
    console.error('Nominal premium tidak cocok', orderId, data.gross_amount, order.gross);
    return { status: 'amount_mismatch' };
  }

  // Transaksi database: webhook dan cek dari browser tidak bisa menambah durasi dua kali.
  await S.db().runTransaction(async (t) => {
    const o = await t.get(ref);
    if (o.data().status === 'paid') return;
    const userRef = S.col('sn_users').doc(order.buyerEmail);
    const u = await t.get(userRef);
    if (order.type === 'coin') {
      const coins = Number((u.exists && u.data().coins) || 0) + order.coins;
      t.set(userRef, { email: order.buyerEmail, coins }, { merge: true });
      t.update(ref, { status: 'paid', paidAt: Date.now() });
      return;
    }
    const current = Number((u.exists && u.data().premiumUntil) || 0);
    const premiumUntil = Math.max(Date.now(), current) + order.days * 86400000;
    t.set(userRef, { email: order.buyerEmail, premiumUntil, premiumPlan: order.planName }, { merge: true });
    t.update(ref, { status: 'paid', paidAt: Date.now(), premiumUntil });
  });
  return { status: 'paid' };
}

async function check(user, orderId, res) {
  const snap = await orders().doc(orderId).get();
  if (!snap.exists || snap.data().buyerEmail !== user.email) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });
  return res.status(200).json(await settle(orderId));
}

module.exports = { createTransaction, createCoinTransaction, settle, check, checkCoin };
