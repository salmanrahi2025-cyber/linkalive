// LinkAlive: checks one page and reports whether it still links to the target domain.
// Runs as a Vercel serverless function at /api/check (POST { pageUrl, target }).

const TIMEOUT_MS = 15000;
const MAX_BYTES = 3 * 1024 * 1024;
const BAD_REL = ['nofollow', 'sponsored', 'ugc'];

function cleanHost(h) {
  return String(h || '').trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

function targetHost(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try { return cleanHost(new URL(s).hostname); } catch { return ''; }
}

function isPrivateHost(host) {
  if (process.env.ALLOW_LOCAL === '1') return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^(127|10|0)\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (host.includes(':')) return true;
  return false;
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function attr(attrs, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

async function readLimited(resp) {
  const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
  if (!reader) return await resp.text();
  const chunks = []; let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    chunks.push(value);
    if (size > MAX_BYTES) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
}

async function checkLink(pageUrl, target) {
  const result = { pageUrl, status: 'error', httpStatus: null, finalUrl: null, links: [], noindex: false, message: '' };

  const tHost = targetHost(target);
  if (!tHost) { result.message = 'Enter a valid website (e.g. example.com).'; return result; }

  let url;
  try {
    let s = String(pageUrl || '').trim();
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    url = new URL(s);
  } catch { result.message = 'Not a valid URL.'; return result; }
  if (isPrivateHost(url.hostname.toLowerCase())) { result.message = 'This address cannot be checked.'; return result; }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let resp, html;
  try {
    resp = await fetch(url.href, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    result.httpStatus = resp.status;
    result.finalUrl = resp.url || url.href;
    html = await readLimited(resp);
  } catch (e) {
    clearTimeout(timer);
    result.status = 'page_down';
    result.message = e.name === 'AbortError' ? 'Page took too long to respond.' : 'Page could not be reached.';
    return result;
  }
  clearTimeout(timer);

  const code = resp.status;
  const server = (resp.headers.get('server') || '').toLowerCase();
  if ([401, 403, 429, 503].includes(code) && (server.includes('cloudflare') || /cf-chl|challenge-platform|just a moment/i.test(html))) {
    result.status = 'blocked';
    result.message = 'The site blocks automated checks. Please open it manually.';
    return result;
  }
  if (code === 403 || code === 429) {
    result.status = 'blocked';
    result.message = `The site refused the check (HTTP ${code}). Please open it manually.`;
    return result;
  }
  if (code >= 400) {
    result.status = 'page_down';
    result.message = `Page returned HTTP ${code}.`;
    return result;
  }

  const xRobots = (resp.headers.get('x-robots-tag') || '').toLowerCase();
  const metaRobots = [...html.matchAll(/<meta\b[^>]*>/gi)]
    .map(m => m[0])
    .filter(t => /name\s*=\s*["']?(robots|googlebot)/i.test(t))
    .map(t => (attr(t, 'content') || '').toLowerCase())
    .join(',');
  result.noindex = xRobots.includes('noindex') || metaRobots.includes('noindex');

  const base = result.finalUrl;
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = m[1];
    const href = attr(attrs, 'href');
    if (!href) continue;
    let abs;
    try { abs = new URL(decodeEntities(href.trim()), base); } catch { continue; }
    if (!/^https?:$/.test(abs.protocol)) continue;
    const h = cleanHost(abs.hostname);
    if (h !== tHost && !h.endsWith('.' + tHost)) continue;
    const rel = (attr(attrs, 'rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
    let anchor = decodeEntities(m[2].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!anchor) {
      const img = m[2].match(/<img\b[^>]*>/i);
      anchor = img ? '[image] ' + (attr(img[0], 'alt') || '') : '[no text]';
    }
    result.links.push({ href: abs.href, anchor: anchor.slice(0, 200), rel: rel.join(' '), follow: !rel.some(r => BAD_REL.includes(r)) });
    if (result.links.length >= 20) break;
  }

  if (result.links.length === 0) {
    result.status = 'removed';
    result.message = 'No link to your website was found on this page.';
  } else if (result.links.some(l => l.follow)) {
    result.status = 'live';
    result.message = result.noindex ? 'Link is live, but the page is set to noindex.' : 'Link is live and dofollow.';
  } else {
    result.status = 'nofollow';
    result.message = 'Link found, but it is marked ' + [...new Set(result.links.flatMap(l => l.rel.split(' ')).filter(r => BAD_REL.includes(r)))].join(' / ') + '.';
  }
  return result;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'Use POST' })); }
  let body = req.body;
  if (!body || typeof body === 'string') {
    try {
      if (typeof body !== 'string') {
        body = await new Promise((ok, bad) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); }); req.on('end', () => ok(d)); req.on('error', bad); });
      }
      body = JSON.parse(body || '{}');
    } catch { body = {}; }
  }
  const out = await checkLink(body.pageUrl, body.target);
  res.statusCode = 200;
  res.end(JSON.stringify(out));
};

module.exports.checkLink = checkLink;
