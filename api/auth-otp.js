// Vercel Serverless Function: /api/auth-otp
// OTP email & pendaftaran di sisi server. Kode OTP TIDAK PERNAH dikirim ke browser, hanya ke email.
//
// Environment variables:
//   FIREBASE_SERVICE_ACCOUNT  (sudah ada)
//   EMAILJS_PRIVATE_KEY       (wajib)  EmailJS > Account > General > Private Key (Access Token)
//   EMAILJS_SERVICE_ID / EMAILJS_TEMPLATE_ID / EMAILJS_PUBLIC_KEY  (opsional, default sama dengan di website)
// Di EmailJS: Account > Security > aktifkan "Allow EmailJS API for non-browser applications".
//
// POST { action: "verify-human", token }                                   (Cloudflare Turnstile, env TURNSTILE_SECRET_KEY)
// POST { action: "delete-users", emails: [...] }   (header Authorization: Bearer <ID token admin>; hapus akun Auth + data Firestore)
// POST { action: "send",     email, purpose: "register" | "login" }
// POST { action: "verify",   email, code }                                 (untuk login)
// POST { action: "register", email, password, name, gradeLevel, referral, code }

const crypto = require('crypto');
let admin = null;
let loadError = null;
try { admin = require('firebase-admin'); } catch (e) { loadError = e; }

const SERVICE_ID = process.env.EMAILJS_SERVICE_ID || 'service_uq691kl';
const TEMPLATE_ID = process.env.EMAILJS_TEMPLATE_ID || 'template_altxtek';
const PUBLIC_KEY = process.env.EMAILJS_PUBLIC_KEY || 'SUwbHWYpDj-gVXckF';
const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_SENDS_PER_HOUR = 6;

let inited = false;
function init() {
  if (inited || admin.apps.length) { inited = true; return; }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  inited = true;
}
function projectId() {
  return process.env.FIREBASE_PROJECT_ID || JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT).project_id;
}
function usersCol(db) {
  return db.collection('artifacts').doc(projectId()).collection('public').doc('data').collection('sn_users');
}
// Di luar jalur "artifacts/..." sehingga tidak bisa dibaca/ditulis klien mana pun (Rules menolak semuanya).
function otpDoc(db, email) {
  return db.collection('private_otp').doc(crypto.createHash('sha256').update(email).digest('hex'));
}

const ipHits = new Map();
function ipLimited(ip, max) {
  const now = Date.now();
  const arr = (ipHits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  ipHits.set(ip, arr);
  return arr.length > max;
}

function hashCode(email, code) {
  const pepper = process.env.MIGRATION_SECRET || projectId();
  return crypto.createHash('sha256').update(email + '|' + code + '|' + pepper).digest('hex');
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const validEmail = (e) => typeof e === 'string' && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

async function authUserExists(email) {
  try { await admin.auth().getUserByEmail(email); return true; } catch (e) { return false; }
}

async function sendEmail(email, code, name) {
  // Bersihkan spasi/baris baru/tanda kutip yang sering ikut tersalin saat menempel di Vercel.
  const key = String(process.env.EMAILJS_PRIVATE_KEY || '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!key) return { ok: false, detail: 'EMAILJS_PRIVATE_KEY belum diatur' };
  if (key === PUBLIC_KEY) return { ok: false, detail: 'EMAILJS_PRIVATE_KEY berisi Public Key. Tempel Private Key, bukan Public Key' };
  const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      service_id: SERVICE_ID,
      template_id: TEMPLATE_ID,
      user_id: PUBLIC_KEY,
      accessToken: key,
      // Beberapa nama alias agar cocok dengan berbagai template EmailJS (to_email, email, to, dst).
      template_params: {
        to_email: email, email, to: email, user_email: email, recipient: email, reply_to: email,
        otp_code: code, otp: code, code,
        user_name: name || email.split('@')[0], name: name || email.split('@')[0]
      }
    })
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    console.error('EmailJS error', r.status, t.slice(0, 300));
    return { ok: false, detail: 'EmailJS ' + r.status + ': ' + t.slice(0, 150) };
  }
  return { ok: true };
}

// Mengembalikan true bila kode benar (dan menghapusnya). Menghitung percobaan salah.
async function checkAndConsume(db, email, code, purpose) {
  const ref = otpDoc(db, email);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, reason: 'expired' };
  const d = snap.data();
  if (d.purpose !== purpose || Date.now() > d.expiresAt) { await ref.delete().catch(() => {}); return { ok: false, reason: 'expired' }; }
  if ((d.attempts || 0) >= MAX_ATTEMPTS) { await ref.delete().catch(() => {}); return { ok: false, reason: 'locked' }; }
  if (!/^\d{6}$/.test(String(code || '')) || !safeEqual(d.hash, hashCode(email, String(code)))) {
    await ref.update({ attempts: (d.attempts || 0) + 1 });
    return { ok: false, reason: 'wrong' };
  }
  await ref.delete().catch(() => {});
  return { ok: true };
}

async function uniqueReferral(db, name) {
  const base = String(name || 'USER').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4).padEnd(4, 'X');
  for (let i = 0; i < 20; i++) {
    const code = 'SN-' + base + String(10 + crypto.randomInt(0, 90));
    const q = await usersCol(db).where('referralCode', '==', code).limit(1).get();
    if (q.empty) return code;
  }
  return 'SN-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

async function verifyHuman(req, res, body, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return res.status(500).json({ ok: false, reason: 'not_configured' });
  if (ipLimited('vh:' + ip, 30)) return res.status(429).json({ ok: false, reason: 'throttled' });
  const token = String(body.token || '');
  if (!token || token.length > 2048) return res.status(400).json({ ok: false });
  try {
    const form = new URLSearchParams({ secret, response: token });
    if (ip && ip !== 'unknown') form.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const data = await r.json();
    if (data && data.success) return res.status(200).json({ ok: true });
    const codes = Array.isArray(data && data['error-codes']) ? data['error-codes'].join(',') : '';
    return res.status(403).json({ ok: false, reason: codes || 'rejected' });
  } catch (e) {
    return res.status(502).json({ ok: false });
  }
}

// Hapus akun dari Firebase Authentication + Firestore (agar email bisa dipakai daftar lagi). Hanya admin.
async function deleteUsers(req, res, body) {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return res.status(401).json({ error: 'Perlu login', reason: 'no_token' });
  let caller;
  try { caller = await admin.auth().verifyIdToken(m[1]); } catch (e) { return res.status(401).json({ error: 'Token tidak valid', reason: 'bad_token' }); }
  const db = admin.firestore();
  const callerEmail = String(caller.email || '').toLowerCase();
  let isAdmin = caller.admin === true;
  if (!isAdmin && callerEmail) {
    const snap = await usersCol(db).doc(callerEmail).get().catch(() => null);
    isAdmin = Boolean(snap && snap.exists && snap.data().role === 'admin');
  }
  if (!isAdmin) return res.status(403).json({ error: 'Hanya admin', reason: 'forbidden' });

  const emails = (Array.isArray(body.emails) ? body.emails : []).map((e) => String(e || '').trim().toLowerCase()).filter(validEmail).slice(0, 200);
  if (!emails.length) return res.status(400).json({ error: 'Tidak ada email', reason: 'empty' });
  const presence = db.collection('artifacts').doc(projectId()).collection('public').doc('data').collection('sn_presence');
  const deleted = []; const failed = [];
  for (const em of emails) {
    if (em === callerEmail) { failed.push(em); continue; }
    try {
      const d = await usersCol(db).doc(em).get();
      if (d.exists && d.data().role === 'admin') { failed.push(em); continue; }
      try { const u = await admin.auth().getUserByEmail(em); await admin.auth().deleteUser(u.uid); }
      catch (e) { if (!e || e.code !== 'auth/user-not-found') throw e; }
      await Promise.all([usersCol(db).doc(em).delete(), presence.doc(em).delete().catch(() => {})]);
      deleted.push(em);
    } catch (e) { console.error('delete-users', em, e && e.code); failed.push(em); }
  }
  return res.status(200).json({ ok: true, deleted, failed });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';

  // ---------- Verifikasi "Saya bukan robot" (Cloudflare Turnstile) ----------
  // Digabung ke file ini agar jumlah fungsi Vercel tetap 12 (batas paket Hobby).
  // Tidak butuh Firebase, jadi dicek sebelum pengecekan Firebase di bawah.
  if (String(body.action || '') === 'verify-human') {
    return verifyHuman(req, res, body, ip);
  }

  if (loadError || !admin) return res.status(500).json({ error: 'firebase-admin belum terpasang' });
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return res.status(500).json({ error: 'FIREBASE_SERVICE_ACCOUNT belum diatur' });
  if (ipLimited(ip, 20)) return res.status(429).json({ error: 'Terlalu banyak percobaan', reason: 'throttled' });

  const action = String(body.action || '');
  if (action === 'delete-users') {
    try { init(); return await deleteUsers(req, res, body); }
    catch (e) { console.error('delete-users error', e); return res.status(500).json({ error: 'Server error' }); }
  }
  const email = String(body.email || '').trim().toLowerCase();
  if (!validEmail(email)) return res.status(400).json({ error: 'Email tidak valid', reason: 'bad_email' });

  try {
    init();
    const db = admin.firestore();

    // ---------- Kirim OTP ----------
    if (action === 'send') {
      const purpose = body.purpose === 'login' ? 'login' : 'register';
      const ref = otpDoc(db, email);
      // Dua pengecekan dijalankan bersamaan agar lebih cepat.
      const [exists, snap] = await Promise.all([authUserExists(email), ref.get()]);
      if (purpose === 'register' && exists) return res.status(409).json({ error: 'Email sudah terdaftar', reason: 'exists' });
      if (purpose === 'login' && !exists) return res.status(404).json({ error: 'Akun tidak ditemukan', reason: 'not_found' });
      const now = Date.now();
      const prev = snap.exists ? snap.data() : {};
      if (prev.sentAt && now - prev.sentAt < RESEND_COOLDOWN_MS) {
        return res.status(429).json({ error: 'Tunggu sebentar sebelum kirim ulang', reason: 'cooldown' });
      }
      const hourStart = prev.hourStart && now - prev.hourStart < 3600000 ? prev.hourStart : now;
      const hourCount = hourStart === prev.hourStart ? (prev.hourCount || 0) : 0;
      if (hourCount >= MAX_SENDS_PER_HOUR) return res.status(429).json({ error: 'Batas kirim OTP per jam tercapai', reason: 'hourly' });

      const code = String(crypto.randomInt(100000, 1000000));
      // Simpan kode dan kirim email bersamaan (bukan satu per satu).
      const [mail] = await Promise.all([
        sendEmail(email, code, String(body.name || '').slice(0, 60)),
        ref.set({ hash: hashCode(email, code), purpose, expiresAt: now + OTP_TTL_MS, attempts: 0, sentAt: now, hourStart, hourCount: hourCount + 1 })
      ]);
      if (!mail.ok) {
        await ref.delete().catch(() => {});
        return res.status(502).json({ error: 'Gagal mengirim email OTP', reason: 'mail_failed', detail: mail.detail });
      }
      return res.status(200).json({ sent: true, expiresInSec: OTP_TTL_MS / 1000 });
    }

    // ---------- Verifikasi OTP login ----------
    if (action === 'verify') {
      const v = await checkAndConsume(db, email, body.code, 'login');
      if (!v.ok) return res.status(401).json({ error: 'Kode OTP tidak sesuai', reason: v.reason });
      return res.status(200).json({ ok: true });
    }

    // ---------- Pendaftaran ----------
    if (action === 'register') {
      const password = typeof body.password === 'string' ? body.password : '';
      const name = String(body.name || '').trim().slice(0, 60) || email.split('@')[0];
      const gradeLevel = String(body.gradeLevel || 'SMA').slice(0, 20);
      const referral = String(body.referral || '').trim().toUpperCase().slice(0, 20);
      if (password.length < 6 || password.length > 128) return res.status(400).json({ error: 'Kata sandi minimal 6 karakter', reason: 'weak' });

      const v = await checkAndConsume(db, email, body.code, 'register');
      if (!v.ok) return res.status(401).json({ error: 'Kode OTP tidak sesuai', reason: v.reason });

      const [authExists, existingDoc, refQuery] = await Promise.all([
        authUserExists(email),
        usersCol(db).doc(email).get(),
        referral ? usersCol(db).where('referralCode', '==', referral).limit(1).get() : Promise.resolve(null)
      ]);
      if (authExists || existingDoc.exists) return res.status(409).json({ error: 'Email sudah terdaftar', reason: 'exists' });
      const validRef = Boolean(refQuery && !refQuery.empty);

      const [, referralCode] = await Promise.all([
        admin.auth().createUser({ email, password, displayName: name, emailVerified: true }),
        uniqueReferral(db, name)
      ]);

      const user = {
        name, email, role: 'student', gradeLevel,
        referralCode,
        referredBy: validRef ? referral : null,
        referralDiscountActive: validRef,
        referralDiscountUsed: false,
        purchasedIds: [], studyProgress: {},
        joinedAt: new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }),
        isOnline: false, lastSeen: 'Belum pernah', lastSeenMs: 0
      };
      await usersCol(db).doc(email).set(user);
      return res.status(200).json({ ok: true, user, referralApplied: validRef });
    }

    return res.status(400).json({ error: 'Aksi tidak dikenal' });
  } catch (e) {
    console.error('auth-otp error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
