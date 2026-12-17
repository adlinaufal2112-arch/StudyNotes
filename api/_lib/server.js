// Fungsi bersama untuk API server (fase 3). Folder berawalan "_" tidak dijadikan endpoint oleh Vercel.
const crypto = require('crypto');
const admin = require('firebase-admin');

let inited = false;
function init() {
  if (inited || admin.apps.length) { inited = true; return; }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  inited = true;
}
function db() { init(); return admin.firestore(); }
function projectId() {
  return process.env.FIREBASE_PROJECT_ID || JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT).project_id;
}
// Koleksi data aplikasi: artifacts/<projectId>/public/data/<nama>
function col(name) {
  return db().collection('artifacts').doc(projectId()).collection('public').doc('data').collection(name);
}

function readBody(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  return b && typeof b === 'object' ? b : {};
}

// Verifikasi ID token Firebase dari header "Authorization: Bearer ...".
async function authUser(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  try {
    init();
    const d = await admin.auth().verifyIdToken(m[1]);
    const anonymous = d.firebase && d.firebase.sign_in_provider === 'anonymous';
    return { uid: d.uid, email: String(d.email || '').toLowerCase(), anonymous: Boolean(anonymous), isAdmin: d.admin === true };
  } catch (e) {
    return null;
  }
}

// ---------- Midtrans ----------
function isProd() { return ['true', '1', 'yes'].includes(String(process.env.MIDTRANS_IS_PRODUCTION || '').trim().toLowerCase()); }
const snapBase = () => (isProd() ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com');
const apiBase = () => (isProd() ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com');
const basicAuth = () => 'Basic ' + Buffer.from(String(process.env.MIDTRANS_SERVER_KEY || '') + ':').toString('base64');

async function midtransStatus(orderId) {
  const r = await fetch(apiBase() + '/v2/' + encodeURIComponent(orderId) + '/status', {
    headers: { accept: 'application/json', authorization: basicAuth() }
  });
  const data = await r.json().catch(() => ({}));
  return { httpStatus: r.status, data };
}

// 'paid' | 'pending' | 'failed'
function classifyStatus(d) {
  const ts = d && d.transaction_status;
  if (ts === 'settlement' || (ts === 'capture' && d.fraud_status === 'accept')) return 'paid';
  if (ts === 'deny' || ts === 'cancel' || ts === 'expire' || ts === 'failure') return 'failed';
  return 'pending';
}

function formatTimestampIndo(ms) {
  try {
    return new Date(ms).toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Jakarta' });
  } catch (e) { return String(ms); }
}

// Mencatat pesanan LUNAS secara atomik dan idempoten: buat order, buka akses PDF, tambah terjual, tandai referral terpakai.
async function fulfillOrder(orderId, paymentLabel) {
  const firestore = db();
  const ckRef = firestore.collection('private_checkouts').doc(orderId);
  return firestore.runTransaction(async (t) => {
    const ckSnap = await t.get(ckRef);
    if (!ckSnap.exists) throw new Error('checkout_not_found');
    const ck = ckSnap.data();
    if (ck.status === 'paid') return { already: true, ck };

    const userRef = col('sn_users').doc(ck.buyerEmail);
    const productRefs = ck.items.map((it) => col('sn_products').doc(String(it.productId)));
    const [userSnap, ...productSnaps] = await Promise.all([t.get(userRef), ...productRefs.map((r) => t.get(r))]);

    const now = Date.now();
    ck.items.forEach((it, idx) => {
      const price = Number(it.price || 0);
      const net = Math.round(price * 0.6);
      t.set(col('sn_orders').doc(`${orderId}-${idx + 1}`), {
        id: `${orderId}-${idx + 1}`,
        orderId,
        productId: it.productId,
        productTitle: it.title,
        sellerEmail: it.sellerEmail,
        buyerEmail: ck.buyerEmail,
        buyerName: ck.buyerName,
        price,
        sellerNetAmount: net,
        adminFeeAmount: price - net,
        platformFee: idx === 0 ? Number(ck.serviceFee || 0) : 0,
        paymentMethod: paymentLabel || 'Midtrans',
        status: 'paid',
        createdAt: formatTimestampIndo(now),
        createdAtMs: now
      });
      if (productSnaps[idx] && productSnaps[idx].exists) {
        t.update(productRefs[idx], { sold: admin.firestore.FieldValue.increment(1) });
      }
    });

    const ids = ck.items.map((it) => String(it.productId));
    const userUpdate = { purchasedIds: admin.firestore.FieldValue.arrayUnion(...ids) };
    if (ck.usedReferral) { userUpdate.referralDiscountUsed = true; userUpdate.referralDiscountActive = false; }
    if (userSnap.exists) t.update(userRef, userUpdate); else t.set(userRef, { email: ck.buyerEmail, name: ck.buyerName, role: 'student', ...userUpdate }, { merge: true });

    t.update(ckRef, { status: 'paid', paidAt: now, paymentLabel: paymentLabel || 'Midtrans' });
    return { already: false, ck };
  });
}

const hits = new Map();
function limited(key, max, windowMs = 60000) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}
function clientIp(req) { return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown'; }

module.exports = { crypto, admin, init, db, col, readBody, authUser, isProd, snapBase, apiBase, basicAuth, midtransStatus, classifyStatus, fulfillOrder, formatTimestampIndo, limited, clientIp };
