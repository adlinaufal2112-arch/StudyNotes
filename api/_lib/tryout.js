// TryOut bertenggat: pengumpulan jawaban, penilaian IRT otomatis, dan hasil.
// Folder _lib tidak dihitung sebagai Serverless Function di Vercel. Dipanggil dari api/midtrans-token.js.
//
// Alur:
//  1. Member mengirim jawaban (tryoutSubmit) sebelum tenggat. Server menilai benar/salah dari kunci di Firestore
//     dan menyimpan HANYA pola benar/salah + jawaban ke koleksi private_tryout_subs (tertutup untuk browser).
//  2. Setelah tenggat lewat (+ masa toleransi), siapa pun yang membuka hasil memicu finalisasi (tryoutResult).
//     Server menghitung skor IRT untuk semua peserta sekaligus dan menyimpannya di private_tryout_results.
//     Hasil final tidak berubah lagi (idempoten) kecuali admin menekan "Hitung ulang".
//  3. Tenggat dicek memakai jam SERVER, bukan jam perangkat member.
const S = require('./server');
const nodeCrypto = require('crypto');

const GRACE_MS = 120000; // toleransi jaringan untuk jawaban yang dikirim otomatis tepat saat tenggat
const subs = () => S.db().collection('private_tryout_subs');
const results = () => S.db().collection('private_tryout_results');
const finals = () => S.db().collection('private_tryout_final');
const unlocks = () => S.db().collection('private_tryout_unlocks');
const lates = () => S.db().collection('private_tryout_late'); // terpisah, jadi tidak pernah masuk peringkat
const UNLOCK_COST = 4;
const ADMIN_EMAILS = String(process.env.ADMIN_EMAILS || 'adlinaufal2112@gmail.com,bungamega121@gmail.com')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

const keyOf = (itemId, subId, email) => [itemId, subId, email].join('__').replace(/\//g, '_');

/* ---------------- Penilaian benar/salah (sama dengan isOk di index.html) ---------------- */
function sameSet(a, b) {
  const x = (a || []).slice().sort().join(','), y = (b || []).slice().sort().join(',');
  return y !== '' && x === y;
}
function isCorrect(q, a) {
  if (q.t === 'pgk') return Array.isArray(a) && sameSet(a, q.keys);
  if (q.t === 'kat') return Array.isArray(a) && a.length === (q.vals || []).length && a.every((v, i) => v === q.vals[i]);
  return a === q.key;
}
// Rapikan jawaban dari browser agar tidak ada nilai aneh masuk database.
function cleanAnswer(q, a) {
  const n = (q.opts || []).length;
  if (q.t === 'pgk') return Array.isArray(a) ? Array.from(new Set(a.map(Number).filter((k) => Number.isInteger(k) && k >= 0 && k < n))).sort((x, y) => x - y) : [];
  if (q.t === 'kat') return (q.vals || []).map((_, i) => { const v = Array.isArray(a) ? Number(a[i]) : -1; return v === 0 || v === 1 ? v : -1; });
  const v = Number(a); return Number.isInteger(v) && v >= 0 && v < n ? v : -1;
}

/* ---------------- IRT: Marginal Maximum Likelihood (EM Bock-Aitkin) ----------------
 * Model: P(benar) = 1 / (1 + exp(-a (theta - b))).
 *  - 'rasch' (1PL): a = 1 untuk semua soal. Dipakai bila peserta masih sedikit (< MIN_2PL), karena parameter daya beda
 *    tidak bisa diestimasi stabil dari sampel kecil.
 *  - '2pl': daya beda (a) dan tingkat kesulitan (b) diestimasi per soal, dengan prior agar stabil.
 * Kemampuan peserta = EAP (rata-rata posterior) dengan prior N(0,1). Skala: skor = 500 + 100 * theta, dibatasi 200 - 800
 * (mengikuti skala laporan UTBK). Jawaban kosong dihitung salah.
 */
const MIN_2PL = 30;
const NQ = 41, QMIN = -4, QMAX = 4;
const quad = (() => {
  const x = [], w = []; let s = 0;
  for (let k = 0; k < NQ; k++) { const t = QMIN + (QMAX - QMIN) * k / (NQ - 1); x.push(t); const p = Math.exp(-t * t / 2); w.push(p); s += p; }
  return { x, w: w.map((v) => v / s) };
})();
const sig = (z) => 1 / (1 + Math.exp(-z));

// U: matriks peserta x soal berisi 0/1. Mengembalikan { theta[], a[], b[], model, iterations }.
function calibrate(U) {
  const N = U.length, M = N ? U[0].length : 0;
  const model = N >= MIN_2PL ? '2pl' : 'rasch';
  // Nilai awal dari proporsi benar (klasik).
  const a = new Array(M).fill(1), c = new Array(M).fill(0); // logit = a*theta + c, b = -c/a
  for (let i = 0; i < M; i++) {
    let r = 0; for (let j = 0; j < N; j++) r += U[j][i];
    const p = (r + 0.5) / (N + 1);
    c[i] = Math.log(p / (1 - p));
  }
  const SA = 0.5, SC = 2.5; // sebaran prior: (a - 1) ~ N(0, SA^2), c ~ N(0, SC^2)
  let it = 0;
  for (; it < 100; it++) {
    // E-step
    const nIQ = Array.from({ length: M }, () => new Float64Array(NQ));
    const rIQ = Array.from({ length: M }, () => new Float64Array(NQ));
    const P = Array.from({ length: M }, (_, i) => quad.x.map((t) => Math.min(1 - 1e-9, Math.max(1e-9, sig(a[i] * t + c[i])))));
    for (let j = 0; j < N; j++) {
      const lp = new Float64Array(NQ);
      for (let q = 0; q < NQ; q++) {
        let l = Math.log(quad.w[q]);
        for (let i = 0; i < M; i++) l += U[j][i] ? Math.log(P[i][q]) : Math.log(1 - P[i][q]);
        lp[q] = l;
      }
      let mx = -Infinity; for (let q = 0; q < NQ; q++) if (lp[q] > mx) mx = lp[q];
      let s = 0; const post = new Float64Array(NQ);
      for (let q = 0; q < NQ; q++) { post[q] = Math.exp(lp[q] - mx); s += post[q]; }
      for (let q = 0; q < NQ; q++) {
        const pq = post[q] / s;
        for (let i = 0; i < M; i++) { nIQ[i][q] += pq; if (U[j][i]) rIQ[i][q] += pq; }
      }
    }
    // M-step: Newton per soal (regresi logistik berbobot + prior)
    let delta = 0;
    for (let i = 0; i < M; i++) {
      let ai = a[i], ci = c[i];
      for (let k = 0; k < 8; k++) {
        let ga = 0, gc = 0, haa = 0, hac = 0, hcc = 0;
        for (let q = 0; q < NQ; q++) {
          const t = quad.x[q], p = sig(ai * t + ci), e = rIQ[i][q] - nIQ[i][q] * p, v = nIQ[i][q] * p * (1 - p);
          ga += e * t; gc += e; haa += v * t * t; hac += v * t; hcc += v;
        }
        gc -= ci / (SC * SC); hcc += 1 / (SC * SC);
        if (model === 'rasch') {
          const step = gc / hcc; ci += step; if (Math.abs(step) < 1e-6) break;
        } else {
          ga -= (ai - 1) / (SA * SA); haa += 1 / (SA * SA);
          const det = haa * hcc - hac * hac;
          const da = (ga * hcc - gc * hac) / det, dc = (gc * haa - ga * hac) / det;
          ai = Math.min(3, Math.max(0.2, ai + da)); ci += dc;
          if (Math.abs(da) + Math.abs(dc) < 1e-6) break;
        }
      }
      delta = Math.max(delta, Math.abs(ai - a[i]), Math.abs(ci - c[i]));
      a[i] = ai; c[i] = ci;
    }
    if (delta < 1e-4) break;
  }
  // Estimasi kemampuan (EAP) memakai parameter akhir
  const theta = U.map((row) => {
    const lp = quad.x.map((t, q) => { let l = Math.log(quad.w[q]); for (let i = 0; i < M; i++) { const p = Math.min(1 - 1e-9, Math.max(1e-9, sig(a[i] * t + c[i]))); l += row[i] ? Math.log(p) : Math.log(1 - p); } return l; });
    const mx = Math.max.apply(null, lp); let s = 0, m = 0;
    lp.forEach((l, q) => { const w = Math.exp(l - mx); s += w; m += w * quad.x[q]; });
    return m / s;
  });
  return { theta, a, b: c.map((ci, i) => -ci / a[i]), model, iterations: it + 1 };
}
const toScale = (th) => Math.min(800, Math.max(200, Math.round(500 + 100 * th)));

/* ---------------- Akses ---------------- */
async function userInfo(email) {
  const s = await S.col('sn_users').doc(email).get();
  return s.exists ? s.data() : {};
}
const isAdminUser = (email, u) => u.role === 'admin' || ADMIN_EMAILS.includes(email);
const isPremiumUser = (email, u) => isAdminUser(email, u) || Number(u.premiumUntil || 0) > Date.now();

// Akun biasa (non-Premium) boleh mengerjakan TryOut yang ditandai gratis, asal sudah mengisi username Instagram.
const IG_RE = /^[A-Za-z0-9._]{1,30}$/;
const igApproved = (u) => !!u && u.igApproved === true;
const canDo = (email, u, it) => isPremiumUser(email, u) || Boolean(it && it.free === true && String(u.igUsername || '').trim() && igApproved(u));
const denyMsg = (it, u) => (it && it.free === true
  ? (String((u && u.igUsername) || '').trim() ? 'Username Instagram-mu belum di-ACC admin. Tunggu persetujuan ya.' : 'Isi username Instagram dulu untuk mengerjakan TryOut gratis.')
  : 'TryOut khusus akun Premium.');

async function loadItem(itemId) {
  const s = await S.col('sn_premium_items').doc(String(itemId)).get();
  if (!s.exists) return null;
  const it = s.data();
  return it.deleted || it.type !== 'tryout' ? null : it;
}

/* ---------------- Susulan: buka dengan COIN ---------------- */
async function unlock(user, body, res) {
  const itemId = String(body.itemId || '');
  const email = user.email.toLowerCase();
  const uu = await userInfo(email);
  const it = await loadItem(itemId);
  if (!it) return res.status(404).json({ error: 'TryOut tidak ditemukan.' });
  if (!canDo(email, uu, it)) return res.status(403).json({ error: denyMsg(it, uu) });
  const deadline = Number(it.deadline || 0);
  if (!deadline) return res.status(400).json({ error: 'TryOut ini tidak memakai tenggat.' });
  if (Date.now() <= deadline + GRACE_MS) return res.status(409).json({ error: 'Susulan bisa dibuka 2 menit setelah tenggat.' });
  const ref = unlocks().doc(keyOf(itemId, 'all', email));
  const userRef = S.col('sn_users').doc(email);
  // Transaksi: klik ganda atau dua tab tidak memotong COIN dua kali.
  const out = await S.db().runTransaction(async (t) => {
    const done = await t.get(ref);
    const u = await t.get(userRef);
    const coins = Number((u.exists && u.data().coins) || 0);
    if (done.exists) return { ok: true, coins };
    if (coins < UNLOCK_COST) return { ok: false, coins };
    t.set(userRef, { coins: coins - UNLOCK_COST }, { merge: true });
    t.set(ref, { itemId, email, cost: UNLOCK_COST, unlockedAt: Date.now() });
    return { ok: true, coins: coins - UNLOCK_COST };
  });
  if (!out.ok) return res.status(402).json({ error: 'COIN kamu tidak cukup.', coins: out.coins });
  return res.status(200).json({ ok: true, coins: out.coins });
}

// Skor susulan memakai parameter soal dari peserta tepat waktu (bila belum ada: a = 1, b = 0).
function scoreOne(resp, items) {
  const lp = quad.x.map((th, q) => resp.reduce((l, v, i) => {
    const x = (items && items[i]) || { a: 1, b: 0 };
    const p = Math.min(1 - 1e-9, Math.max(1e-9, sig(x.a * (th - x.b))));
    return l + Math.log(v ? p : 1 - p);
  }, Math.log(quad.w[q])));
  const mx = Math.max.apply(null, lp);
  let s = 0, m = 0;
  lp.forEach((l, q) => { const w = Math.exp(l - mx); s += w; m += w * quad.x[q]; });
  return toScale(m / s);
}

async function submitLate(user, it, sub, body, res, u) {
  const itemId = String(body.itemId), email = user.email.toLowerCase();
  if (!(await unlocks().doc(keyOf(itemId, 'all', email)).get()).exists) return res.status(403).json({ error: 'Buka TryOut ini dengan COIN dulu.' });
  const fin = await finalize(itemId, false);
  if (fin.status !== 'final') return res.status(409).json({ error: 'Nilai belum final. Coba lagi beberapa menit lagi.' });
  const onTime = await subs().doc(keyOf(itemId, sub.id, email)).get();
  if (onTime.exists) return res.status(409).json({ error: 'Subtes ini sudah kamu kerjakan.', already: true });
  const qs = sub.questions;
  const given = Array.isArray(body.answers) ? body.answers : [];
  const answers = qs.map((q, k) => cleanAnswer(q, given[k]));
  const resp = qs.map((q, k) => (isCorrect(q, answers[k]) ? 1 : 0));
  const info = fin.info && fin.info.subtests && fin.info.subtests[sub.id];
  const result = { score: scoreOne(resp, info && info.items), correct: resp.reduce((x, y) => x + y, 0), total: qs.length };
  const now = Date.now();
  const ref = lates().doc(keyOf(itemId, sub.id, email));
  const stored = await S.db().runTransaction(async (t) => {
    if ((await t.get(ref)).exists) return false;
    t.set(ref, { itemId, subtestId: sub.id, email, name: String(u.name || email.split('@')[0]).slice(0, 80), answers, submittedAt: now, result });
    return true;
  });
  if (!stored) return res.status(409).json({ error: 'Subtes ini sudah kamu kerjakan.', already: true });
  return res.status(200).json({ ok: true, submittedAt: now, result });
}

/* ---------------- Kirim jawaban ---------------- */
async function submit(user, body, res) {
  const itemId = String(body.itemId || ''), subId = String(body.subtestId || '');
  const email = user.email.toLowerCase();
  const u = await userInfo(email);
  const it = await loadItem(itemId);
  if (it && !canDo(email, u, it)) return res.status(403).json({ error: denyMsg(it, u) });
  if (!it && !isPremiumUser(email, u)) return res.status(403).json({ error: 'TryOut khusus akun Premium.' });
  const sub = it && (it.subtests || []).find((s) => s.id === subId && (s.questions || []).length);
  if (!sub) return res.status(404).json({ error: 'TryOut atau subtes tidak ditemukan.' });
  const deadline = Number(it.deadline || 0);
  if (!deadline) return res.status(400).json({ error: 'TryOut ini tidak memakai tenggat.' });
  if (body.late === true && Date.now() > deadline + GRACE_MS) return submitLate(user, it, sub, body, res, u);
  const now = Date.now();
  const openAt = Number(it.openAt || 0);
  if (openAt && now < openAt) return res.status(403).json({ error: 'TryOut ini masih terkunci. Dibuka pada waktu yang dijadwalkan.', locked: true, openAt });
  if (now > deadline + GRACE_MS) return res.status(403).json({ error: 'Tenggat TryOut sudah lewat. Jawaban tidak diterima.', closed: true });

  const ref = subs().doc(keyOf(itemId, subId, email));
  const qs = sub.questions;
  const given = Array.isArray(body.answers) ? body.answers : [];
  const answers = qs.map((q, k) => cleanAnswer(q, given[k]));
  const resp = qs.map((q, k) => (isCorrect(q, answers[k]) ? 1 : 0));
  // Hanya pengiriman pertama yang dihitung (transaksi mencegah kiriman ganda dari dua tab).
  const stored = await S.db().runTransaction(async (t) => {
    const cur = await t.get(ref);
    if (cur.exists) return false;
    t.set(ref, { itemId, subtestId: subId, email, name: String(u.name || email.split('@')[0]).slice(0, 80), answers, resp: resp.join(''), n: qs.length, submittedAt: now });
    return true;
  });
  if (!stored) return res.status(409).json({ error: 'Subtes ini sudah kamu kerjakan. Hanya pengiriman pertama yang dinilai.', already: true });
  return res.status(200).json({ ok: true, deadline, submittedAt: now });
}

/* ---------------- Finalisasi IRT ---------------- */
async function finalize(itemId, force) {
  const it = await loadItem(itemId);
  if (!it || !it.deadline) return { status: 'none' };
  const deadline = Number(it.deadline);
  if (Date.now() < deadline + GRACE_MS) return { status: 'open', deadline };
  const fRef = finals().doc(itemId);
  const fSnap = await fRef.get();
  if (fSnap.exists && !force && fSnap.data().deadline === deadline) return { status: 'final', deadline, info: fSnap.data() };

  const snap = await subs().where('itemId', '==', itemId).get();
  const bySub = {};
  snap.docs.forEach((d) => { const x = d.data(); (bySub[x.subtestId] = bySub[x.subtestId] || []).push(x); });
  const info = { itemId, deadline, finalizedAt: Date.now(), subtests: {} };
  const writes = [];
  for (const sub of (it.subtests || [])) {
    const rows = (bySub[sub.id] || []).filter((r) => r.resp && r.resp.length === (sub.questions || []).length);
    if (!rows.length) continue;
    const U = rows.map((r) => r.resp.split('').map(Number));
    const cal = calibrate(U);
    const scores = cal.theta.map(toScale);
    const order = scores.slice().sort((x, y) => y - x);
    info.subtests[sub.id] = { participants: rows.length, model: cal.model, questions: sub.questions.length };
    rows.forEach((r, j) => {
      const rank = order.indexOf(scores[j]) + 1; // peringkat kompetisi (skor sama = peringkat sama)
      const correct = U[j].reduce((x, y) => x + y, 0);
      writes.push(results().doc(keyOf(itemId, sub.id, r.email)).set({
        itemId, subtestId: sub.id, email: r.email, name: r.name, score: scores[j], theta: Math.round(cal.theta[j] * 1000) / 1000,
        correct, total: sub.questions.length, rank, participants: rows.length, model: cal.model, finalizedAt: info.finalizedAt, deadline
      }));
    });
    // Parameter soal disimpan untuk admin (analisis kualitas soal).
    info.subtests[sub.id].items = cal.b.map((b, i) => ({ a: Math.round(cal.a[i] * 100) / 100, b: Math.round(b * 100) / 100 }));
  }
  for (let k = 0; k < writes.length; k += 50) await Promise.all(writes.slice(k, k + 50));
  await fRef.set(info);
  return { status: 'final', deadline, info };
}

/* ---------------- Ambil hasil milik sendiri ---------------- */
async function myResult(user, body, res) {
  const itemId = String(body.itemId || '');
  const email = user.email.toLowerCase();
  const u = await userInfo(email);
  const it = await loadItem(itemId);
  if (!it) return res.status(isPremiumUser(email, u) ? 404 : 403).json({ error: isPremiumUser(email, u) ? 'TryOut tidak ditemukan.' : 'TryOut khusus akun Premium.' });
  if (!canDo(email, u, it)) return res.status(403).json({ error: denyMsg(it, u) });
  const deadline = Number(it.deadline || 0);
  const openAt = Number(it.openAt || 0);
  if (openAt && Date.now() < openAt && !isAdminUser(email, u)) return res.status(200).json({ status: 'locked', openAt, serverNow: Date.now() });
  const mine = await subs().where('itemId', '==', itemId).where('email', '==', email).get();
  const submitted = {}; mine.docs.forEach((d) => { const x = d.data(); submitted[x.subtestId] = { submittedAt: x.submittedAt }; });
  if (!deadline) return res.status(200).json({ status: 'none', submitted });
  const unlocked = (await unlocks().doc(keyOf(itemId, 'all', email)).get()).exists;
  const late = unlocked ? (await lates().where('itemId', '==', itemId).where('email', '==', email).get()).docs.map((d) => d.data()) : [];
  late.forEach((x) => { submitted[x.subtestId] = { submittedAt: x.submittedAt, late: true }; });
  const fin = await finalize(itemId, false);
  const out = { status: fin.status, deadline, serverNow: Date.now(), submitted, unlocked };
  if (fin.status === 'final') {
    const rs = await results().where('itemId', '==', itemId).where('email', '==', email).get();
    out.results = {}; rs.docs.forEach((d) => { const x = d.data(); out.results[x.subtestId] = { score: x.score, correct: x.correct, total: x.total, rank: x.rank, participants: x.participants, model: x.model }; });
    // Jawaban sendiri dikembalikan agar bisa ditampilkan di pembahasan (hanya setelah tenggat).
    out.answers = {}; mine.docs.forEach((d) => { const x = d.data(); out.answers[x.subtestId] = x.answers; });
  }
  late.forEach((x) => {
    out.results = out.results || {}; out.results[x.subtestId] = Object.assign({ late: true }, x.result);
    out.answers = out.answers || {}; out.answers[x.subtestId] = x.answers;
  });
  return res.status(200).json(out);
}

/* ---------------- Peringkat (leaderboard) Top 10 ---------------- */
// Hanya nilai tepat waktu yang masuk (susulan tidak pernah masuk). Email tidak dikirim ke browser.
const BOARD_TOP = 10;
function rankRows(rows, key) {
  const sorted = rows.slice().sort((x, y) => y[key] - x[key]);
  let last = null, rk = 0;
  sorted.forEach((r, i) => { if (r[key] !== last) { rk = i + 1; last = r[key]; } r.pos = rk; });
  return sorted;
}
async function board(user, body, res) {
  const itemId = String(body.itemId || '');
  const email = user.email.toLowerCase();
  const uu = await userInfo(email);
  const it = await loadItem(itemId);
  if (!it) return res.status(isPremiumUser(email, uu) ? 404 : 403).json({ error: isPremiumUser(email, uu) ? 'TryOut tidak ditemukan.' : 'TryOut khusus akun Premium.' });
  if (!canDo(email, uu, it)) return res.status(403).json({ error: denyMsg(it, uu) });
  if (!Number(it.deadline || 0)) return res.status(200).json({ status: 'none' });
  const fin = await finalize(itemId, false);
  if (fin.status !== 'final') return res.status(200).json({ status: fin.status, deadline: Number(it.deadline), serverNow: Date.now() });
  const rs = (await results().where('itemId', '==', itemId).get()).docs.map((d) => d.data());
  const pub = (r, mine) => ({ name: String(r.name || 'Peserta').slice(0, 40), score: r.score, correct: r.correct, total: r.total, rank: r.pos, me: mine });
  const avgOf = (rows) => (rows.length ? Math.round(rows.reduce((a, r) => a + Number(r.score || 0), 0) / rows.length) : 0);
  const subOut = {};
  const bySub = {};
  rs.forEach((r) => { (bySub[r.subtestId] = bySub[r.subtestId] || []).push(Object.assign({}, r)); });
  Object.keys(bySub).forEach((sid) => {
    const sorted = rankRows(bySub[sid], 'score');
    const mine = sorted.find((r) => r.email === email);
    subOut[sid] = { participants: sorted.length, avg: avgOf(sorted), top: sorted.slice(0, BOARD_TOP).map((r) => pub(r, r.email === email)), mine: mine ? pub(mine, true) : null };
  });
  // Gabungan: rata-rata skor semua subtes yang dikerjakan peserta.
  const per = {};
  rs.forEach((r) => { const p = per[r.email] = per[r.email] || { email: r.email, name: r.name, sum: 0, n: 0, correct: 0, total: 0 }; p.sum += r.score; p.n += 1; p.correct += r.correct; p.total += r.total; });
  const all = Object.keys(per).map((k) => { const p = per[k]; return { email: p.email, name: p.name, score: Math.round(p.sum / p.n), correct: p.correct, total: p.total, subtests: p.n }; });
  const sortedAll = rankRows(all, 'score');
  const meAll = sortedAll.find((r) => r.email === email);
  const pubAll = (r, mine) => Object.assign(pub(r, mine), { subtests: r.subtests });
  return res.status(200).json({
    status: 'final', serverNow: Date.now(),
    overall: { participants: sortedAll.length, avg: avgOf(sortedAll), top: sortedAll.slice(0, BOARD_TOP).map((r) => pubAll(r, r.email === email)), mine: meAll ? pubAll(meAll, true) : null },
    subtests: subOut
  });
}

/* ---------------- Admin: ringkasan dan hitung ulang ---------------- */
async function adminSummary(user, body, res) {
  const email = user.email.toLowerCase();
  const u = await userInfo(email);
  if (!isAdminUser(email, u)) return res.status(403).json({ error: 'Khusus admin.' });
  const itemId = String(body.itemId || '');
  const it = await loadItem(itemId);
  if (!it) return res.status(404).json({ error: 'TryOut tidak ditemukan.' });
  const fin = body.recompute ? await finalize(itemId, true) : await finalize(itemId, false);
  const snap = await subs().where('itemId', '==', itemId).get();
  const count = {}; const people = new Set();
  snap.docs.forEach((d) => { const x = d.data(); count[x.subtestId] = (count[x.subtestId] || 0) + 1; people.add(x.email); });
  let top = [];
  if (fin.status === 'final') {
    const rs = await results().where('itemId', '==', itemId).get();
    top = rs.docs.map((d) => d.data()).sort((x, y) => y.score - x.score).slice(0, 50)
      .map((x) => ({ name: x.name, email: x.email, subtestId: x.subtestId, score: x.score, correct: x.correct, total: x.total, rank: x.rank }));
  }
  return res.status(200).json({ status: fin.status, deadline: Number(it.deadline || 0), people: people.size, count, top, finalizedAt: fin.info ? fin.info.finalizedAt : 0, subtests: fin.info ? fin.info.subtests : {} });
}

/* ---------------- TryOut Gratis: username Instagram ---------------- */
// Simpan username Instagram milik akun yang sedang masuk. Hanya server yang menulis kolom ini.
async function saveIg(user, body, res) {
  const email = user.email.toLowerCase();
  const v = String(body.username || '').trim().replace(/^@/, '');
  if (!IG_RE.test(v)) return res.status(400).json({ error: 'Username Instagram tidak valid. Pakai huruf, angka, titik, atau garis bawah (maks 30).' });
  const igUsername = v.toLowerCase();
  const ref = S.col('sn_users').doc(email);
  const cur = (await ref.get()).data() || {};
  // Username yang sama tidak mengubah status ACC; username baru harus di-ACC ulang oleh admin.
  if (String(cur.igUsername || '') === igUsername) return res.status(200).json({ ok: true, igUsername, igSavedAt: Number(cur.igSavedAt || 0), igApproved: cur.igApproved === true });
  const igSavedAt = Date.now();
  await ref.set({ igUsername, igSavedAt, igApproved: false, igApprovedAt: 0 }, { merge: true });
  return res.status(200).json({ ok: true, igUsername, igSavedAt, igApproved: false });
}

// Admin: daftar username Instagram untuk dicocokkan dengan daftar follower.
async function igList(user, body, res) {
  const email = user.email.toLowerCase();
  if (!isAdminUser(email, await userInfo(email))) return res.status(403).json({ error: 'Khusus admin.' });
  const snap = await S.col('sn_users').where('igUsername', '>', '').get();
  const users = snap.docs.map((d) => { const x = d.data(); return { igUsername: x.igUsername, name: x.name || '', email: String(x.email || d.id), igSavedAt: Number(x.igSavedAt || 0), igApproved: x.igApproved === true, key: d.id }; })
    .sort((a, b) => b.igSavedAt - a.igSavedAt).slice(0, 5000);
  return res.status(200).json({ users });
}

// Admin: ACC / cabut ACC akses TryOut Gratis (satu atau banyak akun sekaligus).
async function igApprove(user, body, res) {
  const email = user.email.toLowerCase();
  if (!isAdminUser(email, await userInfo(email))) return res.status(403).json({ error: 'Khusus admin.' });
  const keys = (Array.isArray(body.emails) ? body.emails : [body.email]).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean).slice(0, 300);
  if (!keys.length) return res.status(400).json({ error: 'Pilih akun yang mau di-ACC.' });
  const approve = body.approve !== false;
  let done = 0;
  for (const k of keys) {
    const ref = S.col('sn_users').doc(k);
    const snap = await ref.get();
    if (!snap.exists || !String((snap.data() || {}).igUsername || '').trim()) continue;
    await ref.set(approve ? { igApproved: true, igApprovedAt: Date.now(), igApprovedBy: email } : { igApproved: false, igApprovedAt: 0, igApprovedBy: email }, { merge: true });
    done += 1;
  }
  return res.status(200).json({ ok: true, approved: approve, count: done });
}

/* ---------------- Sertifikat hasil TryOut (khusus TryOut gratis) ---------------- */
const certs = () => S.db().collection('private_tryout_certs');
const certCount = () => S.db().collection('private_tryout_certcount');
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const wibDate = (ms) => new Date(Number(ms) + 7 * 3600 * 1000);
const fmtTgl = (ms) => { const d = wibDate(ms); return d.getUTCDate() + ' ' + BULAN[d.getUTCMonth()] + ' ' + d.getUTCFullYear(); };
const kategoriOf = (sc) => (sc >= 650 ? 'Sangat Baik' : sc >= 550 ? 'Baik' : sc >= 450 ? 'Cukup' : 'Perlu Ditingkatkan');

// Nomor urut per TryOut dan tetap sama bila sertifikat diunduh ulang: SN-<TKA|UTBK>-<yymmdd tenggat WIB>-<0001>.
// Tiap sertifikat juga punya kode verifikasi acak (key) yang ikut di QR. Nomor berurutan mudah ditebak, jadi
// halaman cek keaslian hanya menjawab bila nomor DAN key cocok.
const newKey = () => nodeCrypto.randomBytes(8).toString('hex');
async function certNumber(itemId, it, email) {
  const ref = certs().doc(keyOf(itemId, 'cert', email));
  const had = await ref.get();
  if (had.exists) {
    const d = had.data();
    if (d.key) return { number: d.number, key: d.key, issuedAt: Number(d.issuedAt || Date.now()) };
    const key = newKey(); await ref.set({ key }, { merge: true });
    return { number: d.number, key, issuedAt: Number(d.issuedAt || Date.now()) };
  }
  const cref = certCount().doc(String(itemId).replace(/\//g, '_'));
  const d0 = wibDate(it.deadline);
  const ymd = String(d0.getUTCFullYear()).slice(2) + String(d0.getUTCMonth() + 1).padStart(2, '0') + String(d0.getUTCDate()).padStart(2, '0');
  const kind = it.category === 'UTBK' ? 'UTBK' : 'TKA';
  return S.db().runTransaction(async (t) => {
    const again = await t.get(ref);
    if (again.exists) { const d = again.data(); return { number: d.number, key: d.key || '', issuedAt: Number(d.issuedAt || Date.now()) }; }
    const c = await t.get(cref);
    const n = (c.exists ? Number(c.data().n || 0) : 0) + 1;
    const number = 'SN-' + kind + '-' + ymd + '-' + String(n).padStart(4, '0');
    const key = newKey(), issuedAt = Date.now();
    t.set(cref, { n });
    t.set(ref, { itemId, email, number, key, seq: n, issuedAt });
    return { number, key, issuedAt };
  });
}

// Data sertifikat milik peserta sendiri. Gambar PDF-nya dibuat di browser (index.html).
async function cert(user, body, res) {
  const itemId = String(body.itemId || '');
  const email = user.email.toLowerCase();
  const u = await userInfo(email);
  const it = await loadItem(itemId);
  if (!it) return res.status(isPremiumUser(email, u) ? 404 : 403).json({ error: isPremiumUser(email, u) ? 'TryOut tidak ditemukan.' : 'TryOut khusus akun Premium.' });
  if (!canDo(email, u, it)) return res.status(403).json({ error: denyMsg(it, u) });
  if (it.free !== true) return res.status(400).json({ error: 'Sertifikat hanya tersedia untuk TryOut gratis.' });
  const deadline = Number(it.deadline || 0);
  if (!deadline) return res.status(400).json({ error: 'TryOut ini tidak memakai tenggat, jadi belum ada nilai resmi untuk sertifikat.' });
  const fin = await finalize(itemId, false);
  if (fin.status !== 'final') return res.status(200).json({ status: fin.status, deadline, serverNow: Date.now() });

  const all = (await results().where('itemId', '==', itemId).get()).docs.map((d) => d.data());
  const lateRows = (await lates().where('itemId', '==', itemId).where('email', '==', email).get()).docs.map((d) => d.data());
  const mine = {};
  all.filter((r) => r.email === email).forEach((r) => { mine[r.subtestId] = { score: r.score, correct: r.correct, total: r.total, late: false }; });
  lateRows.forEach((x) => { if (!mine[x.subtestId] && x.result) mine[x.subtestId] = { score: x.result.score, correct: x.result.correct, total: x.result.total, late: true }; });
  const rows = (it.subtests || []).filter((s) => mine[s.id]).map((s) => ({ name: String(s.name || 'Subtes'), correct: mine[s.id].correct, total: mine[s.id].total, score: mine[s.id].score, kategori: kategoriOf(mine[s.id].score), late: mine[s.id].late }));
  if (!rows.length) return res.status(404).json({ error: 'Kamu belum punya nilai di TryOut ini, jadi sertifikat belum bisa dibuat.' });

  // Peringkat dan rata-rata hanya dari pengerjaan tepat waktu; peserta susulan tidak masuk peringkat.
  const per = {};
  all.forEach((r) => { const p = per[r.email] = per[r.email] || { email: r.email, sum: 0, n: 0 }; p.sum += r.score; p.n += 1; });
  const overall = Object.keys(per).map((k) => ({ email: k, score: Math.round(per[k].sum / per[k].n) }));
  const sorted = rankRows(overall, 'score');
  const meRank = sorted.find((r) => r.email === email);
  const anyLate = rows.some((r) => r.late);
  const total = Math.round(rows.reduce((a, r) => a + r.score, 0) / rows.length);
  const avgAll = overall.length ? Math.round(overall.reduce((a, r) => a + r.score, 0) / overall.length) : total;
  const cn = await certNumber(itemId, it, email);
  const number = cn.number;
  const openAt = Number(it.openAt || 0);
  const tanggal = openAt && fmtTgl(openAt) !== fmtTgl(deadline) ? fmtTgl(openAt) + ' s.d. ' + fmtTgl(deadline) : fmtTgl(deadline);
  const kind = it.category === 'UTBK' ? 'UTBK-SNBT' : 'TKA ' + (it.jenjang === 'SMP' || it.level === 'SMP' ? 'SMP' : 'SMA');
  const ig = String(u.igUsername || '').trim();
  const nm = String(u.name || (all.find((r) => r.email === email) || lateRows[0] || {}).name || email.split('@')[0]).slice(0, 80);
  const out = { number, key: cn.key, name: nm, ig: ig ? '@' + ig : '', title: String(it.title || 'TryOut'), kind, tanggal, issued: fmtTgl(cn.issuedAt), participants: overall.length, avgAll, total, totalKat: kategoriOf(total), rank: !anyLate && meRank ? meRank.pos : null, late: anyLate, rows };
  // Ringkasan untuk halaman cek keaslian (tanpa email dan username Instagram). Diperbarui tiap unduh agar sama dengan PDF terbaru.
  await certs().doc(keyOf(itemId, 'cert', email)).set({ snap: { name: out.name, title: out.title, kind: out.kind, tanggal: out.tanggal, issued: out.issued, participants: out.participants, avgAll: out.avgAll, total: out.total, totalKat: out.totalKat, rank: out.rank, late: out.late, subtests: rows.length } }, { merge: true });
  return res.status(200).json({ status: 'final', cert: out });
}

// Cek keaslian sertifikat (publik, tanpa login). Hanya menjawab bila nomor dan key cocok; selain itu jawabannya sama saja.
const sameKey = (a, b) => typeof a === 'string' && a.length === b.length && nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function certVerify(body, res) {
  const number = String(body.number || '').trim().toUpperCase().slice(0, 40);
  const key = String(body.key || '').trim().toLowerCase().slice(0, 64);
  const notFound = () => res.status(404).json({ valid: false, error: 'Sertifikat tidak ditemukan atau kode verifikasinya tidak cocok.' });
  if (!/^SN-(TKA|UTBK)-\d{6}-\d{4}$/.test(number) || !/^[a-f0-9]{16}$/.test(key)) return notFound();
  const q = await certs().where('number', '==', number).get();
  const hit = q.docs.map((d) => d.data()).find((d) => d.snap && sameKey(d.key, key));
  if (!hit) return notFound();
  return res.status(200).json({ valid: true, number, cert: hit.snap });
}

/* ---------------- Nilai TryOut UTBK milik sendiri (untuk cek rasionalisasi SNBT di Beranda) ---------------- */
async function myScores(user, body, res) {
  const email = user.email.toLowerCase();
  const rs = (await results().where('email', '==', email).get()).docs.map((d) => d.data());
  const per = {};
  rs.forEach((r) => { (per[r.itemId] = per[r.itemId] || []).push(r); });
  const out = [];
  for (const itemId of Object.keys(per).slice(0, 40)) {
    const it = await loadItem(itemId);
    if (!it || it.category !== 'UTBK') continue;
    const sc = per[itemId].map((r) => Number(r.score)).filter((x) => isFinite(x));
    if (!sc.length) continue;
    out.push({ itemId, title: String(it.title || 'TryOut').slice(0, 80), total: Math.round(sc.reduce((a, b) => a + b, 0) / sc.length), subtests: sc.length, deadline: Number(it.deadline || 0) });
  }
  out.sort((a, b) => b.deadline - a.deadline);
  return res.status(200).json({ items: out.slice(0, 10) });
}

module.exports = { myScores, cert, certVerify, saveIg, igList, igApprove, unlock, submit, myResult, board, adminSummary, finalize, calibrate, toScale, isCorrect, GRACE_MS };
