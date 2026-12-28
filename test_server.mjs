// Minimal self-check: run with `node test_server.mjs`.
// Stubs global.fetch so it exercises real routing/validation without calling Notion.
import assert from 'node:assert';

// env vars must be set before server.js is loaded (it reads them at module init)
process.env.NOTION_TOKEN = 'test-token';
process.env.NOTION_CONTACT_DB_ID = 'contact-db';
process.env.NOTION_SURVEY_DB_ID = 'survey-db';

let capturedBody = null;
let notionShouldFail = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('api.notion.com')) {
    capturedBody = JSON.parse(opts.body);
    if (notionShouldFail)
      return {
        ok: false,
        status: 400,
        json: async () => ({ message: 'body.properties.Gender.select.name should be defined' }),
      };
    return { ok: true, json: async () => ({ id: 'fake-page-id' }) };
  }
  return realFetch(url, opts);
};

const { server, contactProperties, surveyProperties } = await import('./server.js');

server.listen(0);
const base = `http://localhost:${server.address().port}`;

async function post(path, body, raw) {
  const res = await fetch(base + path, {
    method: 'POST',
    body: raw !== undefined ? raw : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
async function get(path) {
  const res = await fetch(base + path);
  return { status: res.status, text: await res.text() };
}

// contact: missing required field -> 400
{
  const { status, json } = await post('/api/contact', { phone: '9990001111' });
  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.equal(json.error, 'Please fill in: full name.');
}

// contact: valid submission -> 200, correct Notion payload
{
  const { status, json } = await post('/api/contact', {
    name: 'Ada',
    phone: '9990001111',
    consent: 'yes',
    email: 'a@b.com',
    city: 'Pune',
    message: 'Hello',
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(capturedBody.parent.data_source_id, 'contact-db');
  assert.equal(capturedBody.properties.Name.title[0].text.content, 'Ada');
  assert.equal(capturedBody.properties.Message.rich_text[0].text.content, 'Hello');
}

// contact: malformed email -> 400, never reaches Notion
{
  capturedBody = null;
  const { status, json } = await post('/api/contact', {
    name: 'Ada',
    phone: '9990001111',
    consent: 'yes',
    email: 'not-an-email',
  });
  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.equal(capturedBody, null);
}

// contact: junk phone -> 400
{
  const { status } = await post('/api/contact', { name: 'Ada', phone: 'call me maybe', consent: 'yes' });
  assert.equal(status, 400);
}

// survey: valid submission -> 200, answers folded into one text field
{
  const { status, json } = await post('/api/survey', {
    age: 30,
    gender: 'Male',
    city: 'Delhi',
    adult: 'yes',
    consent: 'yes',
    question_1: 'Yes',
    question_12: ['A', 'B'],
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(capturedBody.parent.data_source_id, 'survey-db');
  assert.match(capturedBody.properties.Answers.rich_text[0].text.content, /question_1: Yes/);
  assert.match(capturedBody.properties.Answers.rich_text[0].text.content, /question_12: A, B/);
}

// survey: out-of-range age -> 400
{
  const { status } = await post('/api/survey', {
    age: 999,
    gender: 'Male',
    city: 'Delhi',
    adult: 'yes',
    consent: 'yes',
  });
  assert.equal(status, 400);
}

// survey: gender not in the allowed set -> 400
{
  const { status } = await post('/api/survey', {
    age: 30,
    gender: 'Robot',
    city: 'Delhi',
    adult: 'yes',
    consent: 'yes',
  });
  assert.equal(status, 400);
}

const validSurvey = {
  age: '18', // the browser form sends strings
  gender: 'Male',
  city: 'Delhi',
  adult: 'yes',
  consent: 'yes',
};
const validContact = { name: 'Ada', phone: '9990001111', consent: 'yes' };

// survey: age 17 -> 400, never reaches Notion
{
  capturedBody = null;
  const { status, json } = await post('/api/survey', { ...validSurvey, age: '17' });
  assert.equal(status, 400);
  assert.equal(json.error, 'You must be 18 or older to take this survey.');
  assert.equal(capturedBody, null);
}

// survey: ages 18 and 120 accepted, 121 rejected
for (const [age, expected] of [['18', 200], ['120', 200], ['121', 400]]) {
  const { status } = await post('/api/survey', { ...validSurvey, age });
  assert.equal(status, expected, `age ${age}`);
}

// both forms: no consent -> 400 and nothing saved; consent -> saved with its date and time
for (const [path, valid] of [['/api/survey', validSurvey], ['/api/contact', validContact]]) {
  for (const consent of [undefined, '', false, 'no']) {
    capturedBody = null;
    const { status, json } = await post(path, { ...valid, consent });
    assert.equal(status, 400, `${path} consent=${consent}`);
    assert.equal(json.error, 'Please tick the consent box to continue.');
    assert.equal(capturedBody, null);
  }
  const { status } = await post(path, valid);
  assert.equal(status, 200);
  assert.equal(capturedBody.properties.Consent.checkbox, true);
  assert.match(capturedBody.properties['Consent time'].date.start, /^\d{4}-\d{2}-\d{2}T.*Z$/);
}

// survey: the 18+ box is required separately from consent
{
  capturedBody = null;
  const { status, json } = await post('/api/survey', { ...validSurvey, adult: undefined });
  assert.equal(status, 400);
  assert.equal(json.error, 'Please confirm that you are 18 or older.');
  assert.equal(capturedBody, null);
}

// survey: each entry gets its own reference, saved and returned; a name or mobile sent anyway is never saved
{
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const { json } = await post('/api/survey', { ...validSurvey, name: 'Bo Secret', mobile: '9998887777' });
    assert.match(json.reference, /^DAD-[A-Z2-9]{10}$/);
    assert.equal(capturedBody.properties.Name.title[0].text.content, json.reference);
    assert.equal('Mobile' in capturedBody.properties, false);
    assert.doesNotMatch(JSON.stringify(capturedBody), /Bo Secret|9998887777/);
    seen.add(json.reference);
  }
  assert.equal(seen.size, 20);
}

// HSTS only when nginx says the visitor used HTTPS
{
  const https = await fetch(base + '/', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(https.headers.get('strict-transport-security'), 'max-age=31536000');
  const http = await fetch(base + '/');
  assert.equal(http.headers.get('strict-transport-security'), null);
}

// malformed JSON body -> 400, not 500
{
  const { status, json } = await post('/api/contact', undefined, '{not json');
  assert.equal(status, 400);
  assert.equal(json.ok, false);
}

// oversized body -> 413
{
  const { status } = await post('/api/contact', undefined, JSON.stringify({ name: 'x'.repeat(200_000) }));
  assert.equal(status, 413);
}

// Notion API failure is logged, but client only sees a generic message (no internal details leaked)
{
  notionShouldFail = true;
  const { status, json } = await post('/api/contact', { name: 'Ada', phone: '9990001111', consent: 'yes' });
  notionShouldFail = false;
  assert.equal(status, 500);
  assert.equal(json.ok, false);
  assert.doesNotMatch(json.error, /Gender|properties/);
}

// .env must never be servable, even though it sits right next to server.js
{
  const { status, text } = await get('/.env');
  assert.equal(status, 404);
  assert.ok(!text.includes('NOTION_TOKEN'));
}

// dotfiles/dot-dirs blocked in general (.git, .gitignore, etc.)
{
  const { status } = await get('/.gitignore');
  assert.equal(status, 404);
}

// real public file still serves normally
{
  const { status, text } = await get('/app.js');
  assert.equal(status, 200);
  assert.ok(text.length > 0);
}

// backend/project files are not part of the public allowlist — must not be servable
for (const path of ['/server.js', '/package.json', '/test_server.mjs', '/NOTION_SETUP.md', '/DEPLOY.md']) {
  const { status } = await get(path);
  assert.equal(status, 404, `${path} should be blocked`);
}

// allowlisted directory still resolves nested files
{
  const { status } = await get('/survey/survey.js');
  assert.equal(status, 200);
}

// traversal through an allowlisted dir prefix must not reach a blocked file
{
  const { status } = await get('/survey/../server.js');
  assert.equal(status, 404);
}

// unit-level: property builders shape data as Notion expects
assert.equal(contactProperties({ name: 'X' }).Name.title[0].text.content, 'X');
assert.equal(surveyProperties({ gender: 'Female' }, 'DAD-X').Gender.select.name, 'Female');

// Clean routes and permanent legacy redirects, including query strings.
for (const path of ['/', '/privacy', '/terms', '/survey']) {
  const result = await get(path);
  assert.equal(result.status, 200, path);
  assert.match(result.text, /<!doctype html>/i);
}
for (const [from, to] of Object.entries({
  '/index.html': '/',
  '/privacy.html': '/privacy',
  '/terms.html': '/terms',
  '/survey/index.html': '/survey',
  '/survey/': '/survey',
  '/privacy/': '/privacy',
  '/terms/': '/terms',
})) {
  const response = await fetch(base + from + '?source=test', { redirect: 'manual' });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), to + '?source=test');
}
assert.equal((await get('/survey/survey.css')).status, 200);
assert.match((await get('/survey')).text, /src="\/survey\/survey.js"/);
assert.equal((await get('/unknown-page')).status, 404);
server.close();
console.log('All server checks passed.');
