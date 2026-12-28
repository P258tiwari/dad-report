// Static file server + form endpoints that write submissions into Notion.
// Run with: node --env-file=.env server.js   (Node 20.6+ needed for --env-file)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize, sep } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const NOTION_TOKEN = process.env.NOTION_TOKEN;
const CONTACT_DB_ID = process.env.NOTION_CONTACT_DB_ID;
const SURVEY_DB_ID = process.env.NOTION_SURVEY_DB_ID;
const MAX_BODY_BYTES = 100_000; // form submissions are tiny; this just blocks abuse

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const GENDER_OPTIONS = ['Male', 'Female', 'Non-binary', 'Prefer not to say', 'Other'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9 +()-]{8,15}$/;

async function notionCreatePage(dataSourceId, properties) {
  if (!NOTION_TOKEN || !dataSourceId) {
    throw new Error(
      'Notion is not configured — set NOTION_TOKEN and the database id env vars (see .env.example).',
    );
  }
  const res = await fetch('https://api.notion.com/v1/pages', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      'Notion-Version': '2025-09-03', // both DBs are Notion's newer multi-data-source type
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ parent: { type: 'data_source_id', data_source_id: dataSourceId }, properties }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `Notion API error ${res.status}`);
  return data;
}

const text = (s) => ({ rich_text: [{ text: { content: String(s ?? '').slice(0, 2000) } }] });
const title = (s) => ({ title: [{ text: { content: String(s ?? '').slice(0, 2000) } }] });

// Written only after validationErrors has confirmed consent. The time is the server's, not the browser's.
const consentProperties = () => ({
  Consent: { checkbox: true },
  'Consent time': { date: { start: new Date().toISOString() } },
});

export function contactProperties(body) {
  return {
    Name: title(body.name),
    Phone: { phone_number: body.phone || null },
    Email: { email: body.email || null },
    City: text(body.city),
    Message: text(body.message),
    Submitted: { date: { start: new Date().toISOString() } },
    ...consentProperties(),
  };
}

// Random, not a counter, so it reveals nothing about other entries. No I, L, O, U, 0 or 1: easy to misread.
const REFERENCE_CHARS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const newReference = () =>
  `DAD-${Array.from({ length: 10 }, () => REFERENCE_CHARS[randomInt(REFERENCE_CHARS.length)]).join('')}`;

export function surveyProperties(body, reference) {
  // ponytail: one "Answers" text column instead of 24 separate Notion columns —
  // upgrade to per-question columns only if you actually need to filter/sort by answer.
  const answers = Object.keys(body)
    .filter((k) => k.startsWith('question_'))
    .sort((a, b) => Number(a.match(/\d+/)) - Number(b.match(/\d+/)))
    .map((k) => `${k}: ${Array.isArray(body[k]) ? body[k].join(', ') : body[k]}`)
    .join('\n');
  return {
    // "Name" is the survey database's title column. New entries hold the reference there, never a person's name.
    Name: title(reference),
    Age: { number: body.age ? Number(body.age) : null },
    Gender: body.gender ? { select: { name: body.gender } } : { select: null },
    City: text(body.city),
    Answers: text(answers),
    Submitted: { date: { start: new Date().toISOString() } },
    ...consentProperties(),
  };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJsonBody(req) {
  // ponytail: drains-then-rejects rather than hard-aborting the socket, so an oversized
  // request still gets a clean 413 instead of a raw connection reset. Bounds memory (stops
  // buffering past the cap) but not time/bandwidth on a very slow/huge upload — add a
  // request timeout at the nginx layer if that ever becomes a real abuse vector.
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'Your message is too long.'));
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Something went wrong. Please try again.'));
      }
    });
    req.on('error', reject);
  });
}

const FIELD_LABELS = { name: 'full name', phone: 'phone number', age: 'age', gender: 'gender', city: 'city' };

function missingFields(body, required) {
  return required.filter((f) => !String(body[f] ?? '').trim()).map((f) => FIELD_LABELS[f] || f);
}

// Trust-boundary validation: HTML5 `required`/`pattern`/`type` attributes only guard the
// browser form — anyone can POST directly to these endpoints, so re-check shape here too.
function validationErrors(body) {
  const errors = [];
  if (body.phone && !PHONE_RE.test(String(body.phone))) errors.push('Please enter a valid phone number.');
  if (body.email && !EMAIL_RE.test(String(body.email)))
    errors.push('Please enter a valid email address.');
  if (body.age !== undefined) {
    const age = Number(body.age);
    if (age < 18) errors.push('You must be 18 or older to take this survey.');
    else if (!Number.isInteger(age) || age > 120) errors.push('Please enter an age between 18 and 120.');
  }
  if (body.gender !== undefined && !GENDER_OPTIONS.includes(body.gender))
    errors.push('Please choose a gender from the list.');
  // 'yes' is the value of the consent checkbox in both forms; an unticked box is not sent at all.
  if (body.consent !== 'yes') errors.push('Please tick the consent box to continue.');
  return errors;
}

async function handleApi(req, res, url) {
  const body = await readJsonBody(req);

  if (url.pathname === '/api/contact') {
    const missing = missingFields(body, ['name', 'phone']);
    if (missing.length) throw new HttpError(400, `Please fill in: ${missing.join(', ')}.`);
    const invalid = validationErrors(body);
    if (invalid.length) throw new HttpError(400, invalid.join(' '));
    await notionCreatePage(CONTACT_DB_ID, contactProperties(body));
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/survey') {
    const missing = missingFields(body, ['age', 'gender', 'city']);
    if (missing.length) throw new HttpError(400, `Please fill in: ${missing.join(', ')}.`);
    const invalid = validationErrors(body);
    if (body.adult !== 'yes') invalid.push('Please confirm that you are 18 or older.');
    if (invalid.length) throw new HttpError(400, invalid.join(' '));
    const reference = newReference();
    await notionCreatePage(SURVEY_DB_ID, surveyProperties(body, reference));
    return sendJson(res, 200, { ok: true, reference });
  }

  throw new HttpError(404, 'Not found');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Allowlist, not blocklist: only these are the actual public site. Everything else in the
// project root (server.js, package.json, test_server.mjs, *.md, .env, .git, …) is backend/
// project plumbing that must never be reachable over HTTP — new public pages need adding here.
const PUBLIC_FILES = new Set(['index.html', 'privacy.html', 'terms.html', 'app.js', 'styles.css']);
const PUBLIC_DIRS = ['assets/', 'survey/'];

function isPublic(relPosix) {
  return PUBLIC_FILES.has(relPosix) || PUBLIC_DIRS.some((dir) => relPosix.startsWith(dir));
}

async function serveStatic(req, res, pathname) {
  const pages = {
    '/': '/index.html',
    '/privacy': '/privacy.html',
    '/terms': '/terms.html',
    '/survey': '/survey/index.html',
  };
  const rel = pages[pathname] || decodeURIComponent(pathname);
  const filePath = normalize(join(ROOT, rel));
  // exact-match ROOT or ROOT+separator, not a string-prefix check — avoids the classic
  // "/var/www/dad-report-evil" sibling-directory bypass of a naive startsWith(ROOT).
  if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  }
  const relFromRoot = filePath
    .slice(ROOT.length + 1)
    .split(sep)
    .join('/');
  if (!isPublic(relFromRoot)) return sendJson(res, 404, { ok: false, error: 'Not found' });
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

export const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Production = HTTPS through nginx, which sets this header (see DEPLOY.md). Local HTTP never gets HSTS.
  if (req.headers['x-forwarded-proto'] === 'https')
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    const redirects = {
      '/index.html': '/',
      '/privacy.html': '/privacy',
      '/terms.html': '/terms',
      '/survey/index.html': '/survey',
      '/survey/': '/survey',
      '/privacy/': '/privacy',
      '/terms/': '/terms',
    };
    if ((req.method === 'GET' || req.method === 'HEAD') && redirects[url.pathname]) {
      res.writeHead(301, { Location: redirects[url.pathname] + url.search });
      return res.end();
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { ok: false, error: err.message });
    } else {
      // Never forward raw error text (Notion errors can include internal property/schema
      // names) to the client — log full detail server-side, return a generic message.
      console.error(err);
      sendJson(res, 500, { ok: false, error: 'Something went wrong. Please try again.' });
    }
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Bind to localhost only: in production nginx is the only public entry point.
  server.listen(PORT, '127.0.0.1', () => console.log(`DAD Reports site running at http://localhost:${PORT}`));
}
