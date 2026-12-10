// VGF studio: private login (email link to OWNER_EMAIL) + saved designs (Upstash)
//
// POST /api/studio {action:'link'}            -> emails a login link to OWNER_EMAIL (no address can be typed in)
// GET  /api/studio?login=TOKEN                -> sets the studio cookie (30 days), goes to /studio.html
// GET  /api/studio?logout=1                   -> clears the cookie
// GET  /api/studio?me=1                       -> {auth:true|false}
// GET  /api/studio?list=1                     -> [{id,name,fmt,updated,thumb}]          (login needed)
// GET  /api/studio?id=ID                      -> {id,name,data}                           (login needed)
// POST /api/studio {action:'save',id,name,fmt,thumb,data}  -> {ok,id}                     (login needed)
// POST /api/studio {action:'del',id}          -> {ok}                                     (login needed)
const crypto = require('crypto');
const { redis, sendMail, sign, limit, body } = require('./_lib');

const COOKIE = 'vgf_studio';
const DAYS = 30;
const META = 'vgf:studio:meta';
const DKEY = (id) => 'vgf:studio:d:' + id;
const MAX = 900000; // Upstash free plan: 1 MB per request

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function authed(req) {
  const v = cookies(req)[COOKIE];
  if (!v || !process.env.ADMIN_SECRET) return false;
  const [exp, sig] = v.split('.');
  return Number(exp) > Date.now() && same(sig || '', sign('studio:' + exp));
}
const okId = (id) => /^[a-z0-9]{6,24}$/.test(String(id || ''));

module.exports = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!process.env.ADMIN_SECRET) return res.status(500).json({ error: 'ADMIN_SECRET is not set in Vercel' });
    const q = req.query || {};
    const host = req.headers['x-forwarded-host'] || req.headers.host;

    if (req.method === 'GET') {
      if (q.login) {
        const k = 'vgf:studio:login:' + String(q.login).replace(/[^a-f0-9]/g, '');
        const hit = await redis(['GET', k]);
        if (!hit) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.status(403).send('<body style="font:16px system-ui;padding:24px">This link expired or was already used. <a href="/studio.html">Ask for a new one</a>.'); }
        await redis(['DEL', k]);
        const exp = Date.now() + DAYS * 864e5;
        res.setHeader('Set-Cookie', COOKIE + '=' + exp + '.' + sign('studio:' + exp) + '; Path=/; Max-Age=' + DAYS * 86400 + '; HttpOnly; Secure; SameSite=Lax');
        res.setHeader('Location', '/studio.html');
        return res.status(302).end();
      }
      if (q.logout) {
        res.setHeader('Set-Cookie', COOKIE + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
        res.setHeader('Location', '/studio.html');
        return res.status(302).end();
      }
      if (q.me) return res.status(200).json({ auth: authed(req) });
      if (!authed(req)) return res.status(401).json({ error: 'login needed' });
      if (q.list) {
        const all = (await redis(['HGETALL', META])) || [];
        const out = [];
        for (let i = 0; i < all.length; i += 2) { try { out.push(JSON.parse(all[i + 1])); } catch (e) {} }
        out.sort((a, b) => (b.updated || 0) - (a.updated || 0));
        return res.status(200).json(out);
      }
      if (q.id) {
        if (!okId(q.id)) return res.status(400).json({ error: 'bad id' });
        const d = await redis(['GET', DKEY(q.id)]);
        if (!d) return res.status(404).json({ error: 'not found' });
        return res.status(200).json(JSON.parse(d));
      }
      return res.status(400).json({ error: 'nothing asked' });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
    const b = await body(req);

    if (b.action === 'link') {
      if (!process.env.OWNER_EMAIL) return res.status(500).json({ error: 'OWNER_EMAIL is not set in Vercel' });
      if (!(await limit(req, 'stlink', 4, 900))) return res.status(429).json({ error: 'too many links, wait 15 minutes' });
      const tok = crypto.randomBytes(16).toString('hex');
      await redis(['SET', 'vgf:studio:login:' + tok, '1', 'EX', 900]);
      const url = 'https://' + host + '/api/studio?login=' + tok;
      await sendMail({
        subject: 'Your VGF studio login link',
        html: '<p>Open the studio (link works once, for 15 minutes):</p><p><a href="' + url + '" style="font-size:18px">log in to the studio</a></p><p>You stay logged in on that browser for ' + DAYS + ' days. If you did not ask for this, just ignore it.</p>',
        text: 'Log in to the VGF studio (works once, 15 minutes): ' + url,
      });
      return res.status(200).json({ ok: true });
    }

    if (!authed(req)) return res.status(401).json({ error: 'login needed' });

    if (b.action === 'save') {
      const id = okId(b.id) ? b.id : crypto.randomBytes(6).toString('hex');
      const data = b.data && typeof b.data === 'object' ? b.data : null;
      if (!data) return res.status(400).json({ error: 'no design' });
      const name = String(b.name || 'untitled').slice(0, 80);
      const full = JSON.stringify({ id, name, data });
      if (full.length > MAX) return res.status(413).json({ error: 'design too big (uploaded images?)' });
      const thumb = typeof b.thumb === 'string' && b.thumb.startsWith('data:image/') && b.thumb.length < 60000 ? b.thumb : '';
      await redis(['SET', DKEY(id), full]);
      await redis(['HSET', META, id, JSON.stringify({ id, name, fmt: String(b.fmt || '').slice(0, 20), updated: Date.now(), thumb })]);
      return res.status(200).json({ ok: true, id });
    }
    if (b.action === 'del') {
      if (!okId(b.id)) return res.status(400).json({ error: 'bad id' });
      await redis(['DEL', DKEY(b.id)]);
      await redis(['HDEL', META, b.id]);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server error' });
  }
};
