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

const GRACE_MS = 120000; // toleransi jaringan untuk jawaban yang dikirim otomatis tepat saat tenggat
const subs = () => S.db().collection('private_tryout_subs');
const results = () => S.db().collection('private_tryout_results');
const finals = () => S.db().collection('private_tryout_final');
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

async function loadItem(itemId) {
  const s = await S.col('sn_premium_items').doc(String(itemId)).get();
  if (!s.exists) return null;
  const it = s.data();
  return it.deleted || it.type !== 'tryout' ? null : it;
}

/* ---------------- Kirim jawaban ---------------- */
async function submit(user, body, res) {
  const itemId = String(body.itemId || ''), subId = String(body.subtestId || '');
  const email = user.email.toLowerCase();
  const u = await userInfo(email);
  if (!isPremiumUser(email, u)) return res.status(403).json({ error: 'TryOut khusus akun Premium.' });
  const it = await loadItem(itemId);
  const sub = it && (it.subtests || []).find((s) => s.id === subId && (s.questions || []).length);
  if (!sub) return res.status(404).json({ error: 'TryOut atau subtes tidak ditemukan.' });
  const deadline = Number(it.deadline || 0);
  if (!deadline) return res.status(400).json({ error: 'TryOut ini tidak memakai tenggat.' });
  const now = Date.now();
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
  if (!isPremiumUser(email, u)) return res.status(403).json({ error: 'TryOut khusus akun Premium.' });
  const it = await loadItem(itemId);
  if (!it) return res.status(404).json({ error: 'TryOut tidak ditemukan.' });
  const deadline = Number(it.deadline || 0);
  const mine = await subs().where('itemId', '==', itemId).where('email', '==', email).get();
  const submitted = {}; mine.docs.forEach((d) => { const x = d.data(); submitted[x.subtestId] = { submittedAt: x.submittedAt }; });
  if (!deadline) return res.status(200).json({ status: 'none', submitted });
  const fin = await finalize(itemId, false);
  const out = { status: fin.status, deadline, serverNow: Date.now(), submitted };
  if (fin.status === 'final') {
    const rs = await results().where('itemId', '==', itemId).where('email', '==', email).get();
    out.results = {}; rs.docs.forEach((d) => { const x = d.data(); out.results[x.subtestId] = { score: x.score, correct: x.correct, total: x.total, rank: x.rank, participants: x.participants, model: x.model }; });
    // Jawaban sendiri dikembalikan agar bisa ditampilkan di pembahasan (hanya setelah tenggat).
    out.answers = {}; mine.docs.forEach((d) => { const x = d.data(); out.answers[x.subtestId] = x.answers; });
  }
  return res.status(200).json(out);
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

module.exports = { submit, myResult, adminSummary, finalize, calibrate, toScale, isCorrect, GRACE_MS };
