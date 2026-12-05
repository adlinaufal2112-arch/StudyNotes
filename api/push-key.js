// GET /api/push-key -> { key } : kunci publik VAPID (aman dibagikan) untuk langganan push di browser.
module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const key = process.env.VAPID_PUBLIC_KEY || '';
  if (!key) return res.status(503).json({ error: 'Push belum dikonfigurasi di server.' });
  return res.status(200).json({ key });
};
