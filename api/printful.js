// VGF studio <-> Printful mockup generator (the token stays on the server: PRINTFUL_TOKEN, optional PRINTFUL_STORE_ID)
// Everything needs the studio login, except ?f= (the print file Printful downloads, protected by a signature).
//
// GET  /api/printful?catalog=1              -> the studio's products [{id,title,model,brand,image}]
// GET  /api/printful?product=ID             -> Printful /products/ID (product + variants)
// GET  /api/printful?printfiles=ID          -> Printful /mockup-generator/printfiles/ID (placements, styles, print areas)
// GET  /api/printful?templates=ID           -> Printful /mockup-generator/templates/ID
// POST /api/printful {action:'upload',data} -> stores a print (data:image/png;base64) for 2 h, returns {url} that Printful can download
// GET  /api/printful?f=ID&s=SIG             -> serves that print (public, signed)
// POST /api/printful {action:'task',product,body} -> Printful create-task (body = Printful's task body)
// GET  /api/printful?task=KEY               -> Printful task status / mockup URLs
// GET  /api/printful?img=URL                -> fetches a finished mockup image (Printful hosts only), so the studio can export it
const crypto = require('crypto');
const { redis, sign, body } = require('./_lib');

const API = 'https://api.printful.com';
const WANT = [
  { key: 'gildan5000', test: (s) => /gildan/i.test(s) && /\b5000\b/.test(s) && !/5000b/i.test(s) },
  { key: 'gildan5000b', test: (s) => /gildan/i.test(s) && /5000b/i.test(s) },
  { key: 'bella1012', test: (s) => /bella/i.test(s) && /\b1012\b/.test(s) },
];

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function authed(req) {
  const v = cookies(req).vgf_studio;
  if (!v || !process.env.ADMIN_SECRET) return false;
  const [exp, sig] = v.split('.');
  return Number(exp) > Date.now() && same(sig || '', sign('studio:' + exp));
}
async function pf(path, opts) {
  const h = { Authorization: 'Bearer ' + process.env.PRINTFUL_TOKEN, 'Content-Type': 'application/json' };
  if (process.env.PRINTFUL_STORE_ID) h['X-PF-Store-Id'] = process.env.PRINTFUL_STORE_ID;
  const r = await fetch(API + path, Object.assign({ headers: h }, opts || {}));
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) { const m = (j && (j.error && (j.error.message || j.error.reason) || j.result)) || ('Printful error ' + r.status); const er = new Error(typeof m === 'string' ? m : JSON.stringify(m)); er.status = r.status; throw er; }
  return j;
}
async function cached(key, secs, fn) {
  try { const c = await redis(['GET', key]); if (c) return JSON.parse(c); } catch (e) {}
  const v = await fn();
  try { await redis(['SET', key, JSON.stringify(v), 'EX', secs]); } catch (e) {}
  return v;
}
const num = (v) => /^\d{1,7}$/.test(String(v || '')) ? String(v) : null;

module.exports = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const q = req.query || {};
    const host = req.headers['x-forwarded-host'] || req.headers.host;

    // public: the print file Printful downloads
    if (req.method === 'GET' && q.f) {
      const id = String(q.f).replace(/[^a-f0-9]/g, '');
      if (!id || !same(String(q.s || ''), sign('pf:' + id))) return res.status(403).send('no');
      const d = await redis(['GET', 'vgf:pf:f:' + id]);
      if (!d) return res.status(404).send('gone');
      const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(d);
      if (!m) return res.status(500).send('bad file');
      res.setHeader('Content-Type', m[1]);
      return res.status(200).send(Buffer.from(m[2], 'base64'));
    }

    if (!authed(req)) return res.status(401).json({ error: 'login needed' });
    if (!process.env.PRINTFUL_TOKEN) return res.status(500).json({ error: 'PRINTFUL_TOKEN is not set in Vercel' });

    if (req.method === 'GET') {
      if (q.catalog) {
        const list = await cached('vgf:pf:catalog', 86400, async () => {
          const j = await pf('/products');
          const all = j.result || [];
          return WANT.map((w) => {
            const p = all.find((x) => w.test([x.title, x.brand, x.model].join(' ')));
            return p ? { key: w.key, id: p.id, title: p.title, model: p.model, brand: p.brand, image: p.image } : { key: w.key, missing: true };
          });
        });
        return res.status(200).json(list);
      }
      if (q.product) { const id = num(q.product); if (!id) return res.status(400).json({ error: 'bad id' }); return res.status(200).json(await cached('vgf:pf:p:' + id, 86400, async () => (await pf('/products/' + id)).result)); }
      if (q.printfiles) { const id = num(q.printfiles); if (!id) return res.status(400).json({ error: 'bad id' }); return res.status(200).json(await cached('vgf:pf:pf:' + id, 86400, async () => (await pf('/mockup-generator/printfiles/' + id)).result)); }
      if (q.templates) { const id = num(q.templates); if (!id) return res.status(400).json({ error: 'bad id' }); return res.status(200).json(await cached('vgf:pf:t:' + id, 86400, async () => (await pf('/mockup-generator/templates/' + id)).result)); }
      if (q.task) return res.status(200).json((await pf('/mockup-generator/task?task_key=' + encodeURIComponent(String(q.task).slice(0, 80)))).result);
      if (q.img) {
        let u; try { u = new URL(String(q.img)); } catch (e) { return res.status(400).json({ error: 'bad url' }); }
        if (u.protocol !== 'https:' || !/(^|\.)(printful\.com|amazonaws\.com|printfulcdn\.com)$/i.test(u.hostname)) return res.status(400).json({ error: 'not a Printful image' });
        const r = await fetch(u.toString());
        if (!r.ok) return res.status(502).json({ error: 'image ' + r.status });
        res.setHeader('Content-Type', r.headers.get('content-type') || 'image/jpeg');
        return res.status(200).send(Buffer.from(await r.arrayBuffer()));
      }
      return res.status(400).json({ error: 'nothing asked' });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
    const b = await body(req);
    if (b.action === 'upload') {
      const d = String(b.data || '');
      if (!/^data:image\/(png|jpeg);base64,/.test(d)) return res.status(400).json({ error: 'PNG or JPEG data needed' });
      if (d.length > 950000) return res.status(413).json({ error: 'print too big' });
      const id = crypto.randomBytes(8).toString('hex');
      await redis(['SET', 'vgf:pf:f:' + id, d, 'EX', 7200]);
      return res.status(200).json({ url: 'https://' + host + '/api/printful?f=' + id + '&s=' + sign('pf:' + id) });
    }
    if (b.action === 'task') {
      const id = num(b.product);
      if (!id || !b.body || typeof b.body !== 'object') return res.status(400).json({ error: 'product and body needed' });
      const j = await pf('/mockup-generator/create-task/' + id, { method: 'POST', body: JSON.stringify(b.body) });
      return res.status(200).json(j.result);
    }
    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error(e);
    return res.status(e.status && e.status < 600 ? (e.status === 401 || e.status === 403 ? 502 : e.status) : 500).json({ error: e.message || 'server error' });
  }
};
