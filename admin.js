// Fonction serveur Vercel de l'admin : lit et enregistre products.json dans GitHub.
// Variables Vercel : ADMIN_PASSWORD, GITHUB_TOKEN, GITHUB_REPO (ex : monpseudo/mon-depot), GITHUB_BRANCH (facultatif).
const crypto = require('crypto');

const CATS = ['Headphones', 'Earbuds', 'PowerBanks'];
const IMG = /^(data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+|images\/[\w.-]+)$/;
const fails = new Map(); // essais ratés par adresse IP (mémoire du serveur : protection simple)
const WAIT = 15 * 60 * 1000, MAX_FAILS = 8;

const same = (a, b) => {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const send = (res, code, body) => res.status(code).json(body);

function github(suffix, opt = {}) {
  const branch = process.env.GITHUB_BRANCH || 'main';
  return fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO}/contents/products.json?ref=${encodeURIComponent(branch)}${suffix}`, {
    ...opt,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'User-Agent': 'youz-store-admin',
      'X-GitHub-Api-Version': '2022-11-28',
      ...opt.headers,
    },
    signal: AbortSignal.timeout(15000),
  });
}

async function readCurrent() {
  const r = await github('', { headers: { Accept: 'application/vnd.github.raw+json' } });
  if (!r.ok) throw new Error('read ' + r.status);
  return JSON.parse(await r.text());
}

// Valide strictement ce que le navigateur envoie. La palette de couleurs reste celle du serveur.
function clean(input, palette) {
  if (!input || !Array.isArray(input.products) || input.products.length < 1 || input.products.length > 60) return null;
  const ids = new Set(), out = [];
  const s = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) : '');
  for (const p of input.products) {
    if (!p || typeof p.id !== 'string' || !/^[\w-]{1,40}$/.test(p.id) || ids.has(p.id)) return null;
    ids.add(p.id);
    const price = Number(p.price);
    if (!Number.isInteger(price) || price < 1 || price > 10000000) return null;
    if (!CATS.includes(p.category)) return null;
    const n = p.name || {};
    const name = { fr: s(n.fr), ar: s(n.ar), en: s(n.en) };
    if (!name.fr) return null;
    const colors = (Array.isArray(p.colors) ? p.colors : []).filter((k, i, a) => palette[k] && a.indexOf(k) === i);
    const images = (Array.isArray(p.images) ? p.images : []).slice(0, 4);
    for (const u of images) if (typeof u !== 'string' || u.length > 450000 || !IMG.test(u)) return null;
    out.push({ id: p.id, category: p.category, price, colors, name, images });
  }
  return { palette, products: out };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'method' });
  }
  const { ADMIN_PASSWORD, GITHUB_TOKEN, GITHUB_REPO } = process.env;
  if (!ADMIN_PASSWORD || !GITHUB_TOKEN || !GITHUB_REPO) return send(res, 500, { ok: false, error: 'config' });

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || '?';
  const rec = fails.get(ip);
  if (rec && rec.n >= MAX_FAILS && Date.now() - rec.t < WAIT) return send(res, 429, { ok: false, error: 'locked' });

  if (typeof body.password !== 'string' || !same(body.password, ADMIN_PASSWORD)) {
    fails.set(ip, { n: (rec && Date.now() - rec.t < WAIT ? rec.n : 0) + 1, t: Date.now() });
    await new Promise((r) => setTimeout(r, 800));
    return send(res, 401, { ok: false, error: 'password' });
  }
  fails.delete(ip);

  try {
    if (body.action === 'load') {
      return send(res, 200, { ok: true, data: await readCurrent() });
    }
    if (body.action === 'save') {
      const current = await readCurrent();
      const data = clean(body.data, current.palette || {});
      if (!data) return send(res, 400, { ok: false, error: 'invalid' });
      const text = JSON.stringify(data, null, 2) + '\n';
      if (Buffer.byteLength(text) > 3500000) return send(res, 400, { ok: false, error: 'toobig' });
      const meta = await github('', { headers: { Accept: 'application/vnd.github+json' } });
      if (!meta.ok) throw new Error('meta ' + meta.status);
      const { sha } = await meta.json();
      const put = await github('', {
        method: 'PUT',
        headers: { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Mise à jour des produits (admin)',
          content: Buffer.from(text).toString('base64'),
          sha,
          branch: process.env.GITHUB_BRANCH || 'main',
        }),
      });
      if (put.status === 409 || put.status === 422) return send(res, 409, { ok: false, error: 'conflict' });
      if (!put.ok) throw new Error('put ' + put.status);
      return send(res, 200, { ok: true });
    }
    return send(res, 400, { ok: false, error: 'action' });
  } catch (e) {
    console.error('Admin : erreur GitHub', e && e.message);
    return send(res, 502, { ok: false, error: 'github' });
  }
};
