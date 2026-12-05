// POST /api/pdf   (Authorization: Bearer <ID token>)
//   { action: "preview", productId }           -> PDF 1 halaman (boleh untuk tamu/anonim)
//   { action: "meta",    productId }           -> info jumlah potongan file (hanya pembeli/pemilik/admin)
//   { action: "chunk",   productId, index }    -> satu potongan base64 file lengkap (hanya pembeli/pemilik/admin)
// File lengkap tidak lagi bisa dibaca langsung dari Firestore oleh browser.
const S = require('./_lib/server');
let PDFLib = null;
try { PDFLib = require('pdf-lib'); } catch (e) { PDFLib = null; }

const CHUNK = 700000;

async function loadProduct(productId) {
  const s = await S.col('sn_products').doc(String(productId)).get();
  return s.exists ? s.data() : null;
}

async function canReadFull(user, product, productId) {
  if (!user || user.anonymous) return false;
  if (user.isAdmin) return true;
  if (String(product.authorEmail || '').toLowerCase() === user.email) return true;
  const u = await S.col('sn_users').doc(user.email).get();
  const owned = u.exists ? (u.data().purchasedIds || []).map(String) : [];
  return owned.includes(String(productId));
}

// Ambil seluruh file (base64) dari potongan Firestore atau data lama (pdfBase64).
async function readAllBase64(product) {
  if (product.pdfFile && product.pdfFile.fileId && product.pdfFile.chunks) {
    const fid = product.pdfFile.fileId;
    const refs = [];
    for (let i = 0; i < product.pdfFile.chunks; i++) refs.push(S.col('sn_pdf_files').doc(`${fid}_${i}`));
    const snaps = await S.db().getAll(...refs);
    let out = '';
    for (const s of snaps) { if (!s.exists) return null; out += s.data().data || ''; }
    return out;
  }
  if (typeof product.pdfBase64 === 'string' && product.pdfBase64) return product.pdfBase64;
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return res.status(500).json({ error: 'FIREBASE_SERVICE_ACCOUNT belum diatur' });

  const user = await S.authUser(req);
  if (!user) return res.status(401).json({ error: 'Perlu sesi Firebase.' });
  if (S.limited('pdf:' + S.clientIp(req), 120)) return res.status(429).json({ error: 'Terlalu banyak permintaan.' });

  try {
    const body = S.readBody(req);
    const action = String(body.action || '');
    const productId = String(body.productId || '');
    if (!productId) return res.status(400).json({ error: 'productId wajib.' });
    const product = await loadProduct(productId);
    if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan.' });

    // ---------- Preview 1 halaman ----------
    if (action === 'preview') {
      if (!PDFLib) return res.status(500).json({ error: 'pdf-lib belum terpasang di server.' });
      if (S.limited('pdfprev:' + S.clientIp(req), 30)) return res.status(429).json({ error: 'Terlalu banyak permintaan preview.' });
      const key = (product.pdfFile && product.pdfFile.fileId) || ('legacy-' + productId);
      const cacheRef = S.db().collection('private_pdf_previews').doc(String(key));
      const cached = await cacheRef.get();
      if (cached.exists) return res.status(200).json(cached.data());

      const b64 = await readAllBase64(product);
      if (!b64) return res.status(404).json({ error: 'Produk ini belum punya file PDF.' });
      const src = await PDFLib.PDFDocument.load(Buffer.from(b64, 'base64'), { ignoreEncryption: true });
      const out = await PDFLib.PDFDocument.create();
      const [first] = await out.copyPages(src, [0]);
      out.addPage(first);
      const data = Buffer.from(await out.save()).toString('base64');
      const result = { data, pageCount: src.getPageCount() };
      if (data.length < 900000) await cacheRef.set(result).catch(() => {});
      return res.status(200).json(result);
    }

    // ---------- File lengkap: hanya pembeli / pemilik / admin ----------
    if (!(await canReadFull(user, product, productId))) {
      return res.status(403).json({ error: 'Kamu belum memiliki catatan ini.' });
    }
    if (action === 'meta') {
      if (product.pdfFile && product.pdfFile.fileId) {
        return res.status(200).json({ total: Number(product.pdfFile.chunks || 0), name: product.pdfFile.name || '' });
      }
      if (typeof product.pdfBase64 === 'string') return res.status(200).json({ total: Math.ceil(product.pdfBase64.length / CHUNK), name: '' });
      return res.status(404).json({ error: 'Produk ini belum punya file PDF.' });
    }
    if (action === 'chunk') {
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: 'index tidak valid.' });
      if (product.pdfFile && product.pdfFile.fileId) {
        const s = await S.col('sn_pdf_files').doc(`${product.pdfFile.fileId}_${index}`).get();
        if (!s.exists) return res.status(404).json({ error: 'Potongan tidak ditemukan.' });
        return res.status(200).json({ index, data: s.data().data || '' });
      }
      if (typeof product.pdfBase64 === 'string') {
        return res.status(200).json({ index, data: product.pdfBase64.slice(index * CHUNK, (index + 1) * CHUNK) });
      }
      return res.status(404).json({ error: 'Produk ini belum punya file PDF.' });
    }
    return res.status(400).json({ error: 'Aksi tidak dikenal.' });
  } catch (e) {
    console.error('pdf error', e);
    return res.status(500).json({ error: 'Server error' });
  }
};
