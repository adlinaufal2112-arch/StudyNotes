// Vercel Serverless Function: /api/auth-migrate
// Memindahkan akun lama (kata sandi tersimpan di dokumen Firestore sn_users) ke Firebase Authentication.
//
// Environment variables (Vercel > Settings > Environment Variables):
//   FIREBASE_SERVICE_ACCOUNT  (wajib)  isi file JSON service account (seluruh teks JSON)
//   MIGRATION_SECRET          (wajib untuk migrasi massal)  teks rahasia buatanmu sendiri, panjang & acak
//   ADMIN_EMAILS              (opsional) daftar email admin dipisah koma
//
// Mode 1 (otomatis dari halaman login): POST { email, password }
//   Cocokkan kata sandi lama -> buat akun Firebase Auth -> hapus kata sandi dari Firestore.
// Mode 2 (sekali jalan oleh pemilik): POST { mode: "all" } + header x-migration-secret
//   Migrasi semua akun sekaligus, dan memberi klaim admin. Mengembalikan tautan atur-ulang kata sandi admin.

const crypto = require('crypto');
let admin = null;
let loadError = null;
try {
  admin = require('firebase-admin');
} catch (e) {
  loadError = e;
}

const DEFAULT_ADMINS = ['adlinaufal2112@gmail.com', 'bungamega121@gmail.com'];
const ADMIN_NAMES = { 'adlinaufal2112@gmail.com': 'Adli Naufal (Super Admin)', 'bungamega121@gmail.com': 'Bunga Mega (Admin)' };
// Kata sandi demo yang pernah tertulis di source HTML. Akun dengan kata sandi ini TIDAK dibawa ke Firebase Auth.
const KNOWN_PUBLIC_PASSWORDS = ['AdminStudyNotes#2026', 'SellerStudyNotes#2026', 'Pelajar#2026', 'Admin2112', 'Admunge121'];

let inited = false;
function init() {
  if (inited || admin.apps.length) { inited = true; return; }
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  inited = true;
}

function adminEmails() {
  const env = String(process.env.ADMIN_EMAILS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return env.length ? env : DEFAULT_ADMINS;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

const hits = new Map();
function limited(ip, max) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > max;
}

function usersCol(db) {
  const projectId = process.env.FIREBASE_PROJECT_ID || JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT).project_id;
  return db.collection('artifacts').doc(projectId).collection('public').doc('data').collection('sn_users');
}

async function ensureAdminClaim(email) {
  if (!adminEmails().includes(email)) return;
  const u = await admin.auth().getUserByEmail(email);
  await admin.auth().setCustomUserClaims(u.uid, { ...(u.customClaims || {}), admin: true });
}

async function migrateAll(db, res) {
  const snap = await usersCol(db).get();
  const summary = { total: 0, created: 0, alreadyInAuth: 0, passwordRemoved: 0, needReset: [], adminResetLinks: {}, errors: [] };
  const admins = adminEmails();

  for (const d of snap.docs) {
    const data = d.data() || {};
    const email = String(data.email || d.id || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    summary.total++;
    try {
      const legacy = typeof data.password === 'string' ? data.password : '';
      const isAdminAcc = admins.includes(email);
      const unsafe = !legacy || legacy.length < 6 || KNOWN_PUBLIC_PASSWORDS.includes(legacy) || isAdminAcc;

      let exists = true;
      try { await admin.auth().getUserByEmail(email); } catch (e) { exists = false; }

      if (!exists) {
        const pw = unsafe ? crypto.randomBytes(24).toString('base64url') : legacy;
        await admin.auth().createUser({ email, password: pw, displayName: data.name || undefined });
        summary.created++;
        if (unsafe && !isAdminAcc) summary.needReset.push(email);
      } else {
        summary.alreadyInAuth++;
      }
      if (isAdminAcc) {
        await ensureAdminClaim(email);
        summary.adminResetLinks[email] = await admin.auth().generatePasswordResetLink(email);
      }
      if (Object.prototype.hasOwnProperty.call(data, 'password')) {
        await d.ref.update({ password: admin.firestore.FieldValue.delete() });
        summary.passwordRemoved++;
      }
    } catch (e) {
      summary.errors.push({ email, error: String((e && e.message) || e).slice(0, 160) });
    }
  }

  // Pastikan SEMUA email admin punya akun Firebase Auth + dokumen pengguna, walau belum ada di Firestore.
  const seen = new Set(snap.docs.map((d) => String((d.data() || {}).email || d.id).trim().toLowerCase()));
  for (const email of admins) {
    try {
      let exists = true;
      try { await admin.auth().getUserByEmail(email); } catch (e) { exists = false; }
      if (!exists) {
        await admin.auth().createUser({ email, password: crypto.randomBytes(24).toString('base64url') });
        summary.created++;
      }
      await ensureAdminClaim(email);
      if (!seen.has(email)) {
        const name = ADMIN_NAMES[email] || email.split('@')[0] + ' (Admin)';
        await usersCol(db).doc(email).set({
          name, email, role: 'admin', gradeLevel: 'SMA',
          referralCode: 'SN-' + email.replace(/[^a-z0-9]/g, '').toUpperCase().slice(0, 4).padEnd(4, 'X') + String(10 + Math.floor(Math.random() * 89)),
          referredBy: null, referralDiscountActive: false, referralDiscountUsed: false,
          purchasedIds: [], studyProgress: {},
          joinedAt: new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }),
          isOnline: false, lastSeen: 'Belum pernah', lastSeenMs: 0
        }, { merge: true });
        summary.adminDocsCreated = (summary.adminDocsCreated || 0) + 1;
      }
      if (!summary.adminResetLinks[email]) {
        summary.adminResetLinks[email] = await admin.auth().generatePasswordResetLink(email);
      }
    } catch (e) {
      summary.errors.push({ email, error: String((e && e.message) || e).slice(0, 160) });
    }
  }
  return res.status(200).json(summary);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (loadError || !admin) {
    return res.status(500).json({
      error: 'Paket firebase-admin belum terpasang di server. Pastikan package.json ada di folder paling luar proyek, sudah di-push, lalu Redeploy.',
      detail: String((loadError && loadError.message) || '').slice(0, 200)
    });
  }
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return res.status(500).json({ error: 'FIREBASE_SERVICE_ACCOUNT belum diatur' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';

  try {
    init();
    const db = admin.firestore();

    // ---- Migrasi massal (pemilik) ----
    if (body.mode === 'all') {
      const secret = process.env.MIGRATION_SECRET;
      const given = req.headers['x-migration-secret'];
      if (!secret || secret.length < 16 || !given || !safeEqual(given, secret)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      return await migrateAll(db, res);
    }

    // ---- Migrasi otomatis saat login ----
    if (limited(ip, 8)) return res.status(429).json({ error: 'Terlalu banyak percobaan' });
    const email = String(body.email || '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email.includes('@') || email.length > 200 || !password || password.length > 200) {
      return res.status(400).json({ error: 'Data tidak valid' });
    }

    const ref = usersCol(db).doc(email);
    const snap = await ref.get();
    const legacy = snap.exists ? snap.data().password : null;
    if (typeof legacy !== 'string' || !safeEqual(legacy, password)) {
      return res.status(401).json({ error: 'invalid' });
    }

    let exists = true;
    try { await admin.auth().getUserByEmail(email); } catch (e) { exists = false; }
    if (exists) return res.status(409).json({ error: 'invalid' });

    if (password.length < 6) {
      await admin.auth().createUser({ email, password: crypto.randomBytes(24).toString('base64url') });
      await ref.update({ password: admin.firestore.FieldValue.delete() });
      return res.status(200).json({ migrated: false, reason: 'weak' });
    }

    await admin.auth().createUser({ email, password });
    await ensureAdminClaim(email);
    await ref.update({ password: admin.firestore.FieldValue.delete() });
    return res.status(200).json({ migrated: true });
  } catch (e) {
    console.error('auth-migrate error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
