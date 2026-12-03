// Backend pembuat Snap token Midtrans (Vercel Serverless Function).
// Taruh di folder /api pada project Vercel, lalu set Environment Variables:
//   MIDTRANS_SERVER_KEY      = Server Key dari dashboard Midtrans (RAHASIA, jangan taruh di HTML)
//   MIDTRANS_IS_PRODUCTION   = "true" (uang asli) atau "false" (sandbox)
//   ALLOWED_ORIGIN           = (opsional) domain web kamu, mis. https://studynotes.id
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const serverKey = (process.env.MIDTRANS_SERVER_KEY || '').trim();
  if (!serverKey) return res.status(500).json({ error: 'MIDTRANS_SERVER_KEY belum diset di server.' });
  const isProd = process.env.MIDTRANS_IS_PRODUCTION === 'true';

  let body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch (e) { body = null; }
  const td = body && body.transaction_details;
  const items = body && body.item_details;
  if (!td || !td.order_id || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Data transaksi tidak lengkap.' });
  }

  // Validasi: total harus sama dengan jumlah semua item
  const sum = items.reduce((t, i) => t + Number(i.price) * Number(i.quantity || 1), 0);
  if (!Number.isInteger(sum) || sum <= 0 || sum !== Number(td.gross_amount)) {
    return res.status(400).json({ error: 'Total pembayaran tidak sesuai dengan rincian item.' });
  }

  const url = (isProd ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com') + '/snap/v1/transactions';
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Basic ' + Buffer.from(serverKey + ':').toString('base64')
      },
      body: JSON.stringify({
        transaction_details: { order_id: String(td.order_id), gross_amount: sum },
        item_details: items,
        customer_details: body.customer_details || {}
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.token) {
      const detail =
        (Array.isArray(data.error_messages) && data.error_messages.join(', ')) ||
        data.status_message || data.message || data.error || 'tanpa keterangan';
      // Info diagnosa yang aman (BUKAN isi key): awalan, panjang, dan karakter aneh.
      const raw = process.env.MIDTRANS_SERVER_KEY || '';
      const keyInfo = ' [key terbaca: awalan "' + serverKey.slice(0, 11) + '", panjang ' + serverKey.length +
        (raw !== raw.trim() ? ', ADA SPASI/ENTER di ujung' : '') +
        (/["']/.test(serverKey) ? ', ADA TANDA KUTIP' : '') + ']';
      return res.status(502).json({
        error: 'Midtrans menolak transaksi (HTTP ' + r.status + '): ' + detail +
          ' [mode: ' + (isProd ? 'production' : 'sandbox') + ']' + (r.status === 401 ? keyInfo : '')
      });
    }
    return res.status(200).json({ token: data.token, redirect_url: data.redirect_url });
  } catch (e) {
    return res.status(502).json({ error: 'Tidak bisa menghubungi Midtrans.' });
  }
};
