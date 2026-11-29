import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const portal = 'http://127.0.0.1:3000';
const identity = 'http://127.0.0.1:8180';
const mail = 'http://127.0.0.1:8025';
const email = `account-${randomBytes(6).toString('hex')}@example.test`;
const originalPassword = randomBytes(22).toString('base64url');
const newPassword = randomBytes(22).toString('base64url');
const decode = (value) => value.replace(/&amp;|&#38;|&#x26;|&quot;|&#34;/gi,
  (entity) => /^&(?:quot|#34);$/i.test(entity) ? '"' : '&');

function browser() {
  const storage = new Map();
  return async function navigate(target, { body, headers = {}, method = body ? 'POST' : 'GET' } = {}) {
    for (let hop = 0; hop < 15; hop += 1) {
      const url = new URL(target, portal);
      const cookies = storage.get(url.origin) || new Map();
      assert.ok(url.origin === portal || url.origin === identity, 'Account requests must stay inside the test stack');
      const requestHeaders = { Accept: 'text/html', ...headers };
      if (cookies.size) requestHeaders.Cookie = [...cookies.values()].join('; ');
      const response = await fetch(url, { method, body, headers: requestHeaders, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(';', 1)[0];
        const key = pair.split('=', 1)[0];
        if (pair === `${key}=` || /;\s*Max-Age=0(?:;|$)/i.test(value)) cookies.delete(key);
        else cookies.set(key, pair);
      }
      storage.set(url.origin, cookies);
      if (response.status < 300 || response.status >= 400) return { response, url, html: await response.text() };
      target = new URL(response.headers.get('location'), url);
      if ([301, 302, 303].includes(response.status)) {
        method = 'GET';
        body = undefined;
      }
    }
    throw new Error('Too many redirects');
  };
}

function form(page, field) {
  const match = [...page.html.matchAll(/<form\b[^>]*\baction="([^"]+)"[^>]*>[\s\S]*?<\/form>/gi)].find((item) => item[0].includes(`name="${field}"`));
  assert.ok(match, `Expected form with ${field} at ${page.url.pathname}`);
  return new URL(decode(match[1]), page.url);
}

const submit = (navigate, page, field, values) => navigate(form(page, field), { body: new URLSearchParams(values) });

async function emailLink(exclude, label) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const list = await (await fetch(`${mail}/api/v1/messages`)).json();
    const message = list.messages?.find((item) => item.ID !== exclude && item.To.some((to) => to.Address === email));
    if (message) {
      const data = await (await fetch(`${mail}/api/v1/message/${message.ID}`)).json();
      const link = decode(data.HTML.match(/href="([^"]*\/login-actions\/action-token\?[^"#]+)"/)?.[1] || '');
      assert.ok(link && new URL(link).origin === identity, `${label} message must contain a local identity action link`);
      return { id: message.ID, link };
    }
    await sleep(600);
  }
  throw new Error(`${label} message was not delivered`);
}

const navigate = browser();
const page = await navigate('/v1/auth/register');
assert.equal(page.response.status, 200);
assert.equal(page.url.origin, identity);
const registration = await submit(navigate, page, 'firstName', { firstName: 'ندى', lastName: 'حسن', email });
assert.equal(registration.response.status, 200);
assert.equal((await navigate('/v1/me')).response.status, 401);
const verification = await emailLink(undefined, 'Verification');
const verified = await navigate(verification.link);
const setPassword = await submit(navigate, verified, 'password-new', { 'password-new': originalPassword, 'password-confirm': originalPassword });
assert.equal(setPassword.url.origin, portal);
assert.equal(setPassword.url.searchParams.get('workspace'), 'individual');
const signup = await navigate('/v1/individuals/register', { method: 'POST', headers: { 'X-Portal-Request': '1', Origin: portal } });
assert.equal(signup.response.status, 201);
const account = JSON.parse(signup.html);
assert.equal(account.name, 'ندى حسن');
assert.equal(account.email, email);
assert.ok(account.patientId);
console.log('PASS: name and email registration, email confirmation, password setup, individual account');

const company = browser();
const companyLogin = await company('/v1/auth/login?mode=company');
const enrollment = await submit(company, companyLogin, 'username', { username: email, password: originalPassword });
const otpSeed = enrollment.html.match(/name="totpSecret"\s+value="([^"\s]+)"/i)?.[1];
assert.ok(otpSeed, `OTP enrollment expected at ${enrollment.url.pathname}`);
function otp(seed) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', seed).update(counter).digest();
  return ((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}
const firstCode = otp(otpSeed);
const enrolled = await submit(company, enrollment, 'totp', { totp: firstCode, totpSecret: otpSeed, userLabel: 'Test authenticator' });
assert.equal(enrolled.url.searchParams.get('workspace'), 'company');
assert.equal((await company('/v1/company-workspace')).response.status, 200);
console.log('PASS: company login asks for a second factor');

const reset = browser();
const recovery = await reset('/v1/auth/recover');
assert.equal((await submit(reset, recovery, 'username', { username: email })).response.status, 200);
const resetMessage = await emailLink(verification.id, 'Password reset');
const passwordReset = await reset(resetMessage.link);
const changed = await submit(reset, passwordReset, 'password-new', { 'password-new': newPassword, 'password-confirm': newPassword, 'logout-sessions': 'on' });
assert.equal(changed.response.ok, true);
assert.equal((await reset('/v1/me')).response.status, 401);

const login = browser();
const passwordForm = await login('/v1/auth/login');
const rejected = await submit(login, passwordForm, 'username', { username: email, password: originalPassword });
assert.equal(rejected.url.origin, identity);
assert.equal((await login('/v1/me')).response.status, 401);
const companyForm = await login('/v1/auth/login?mode=company');
const challenge = await submit(login, companyForm, 'username', { username: email, password: newPassword });
assert.ok(!challenge.html.includes('name="totpSecret"'), 'Password reset must retain the original OTP enrollment');
if (otp(otpSeed) === firstCode) await sleep(30_000 - Date.now() % 30_000 + 1_500);
const authenticated = await submit(login, challenge, 'otp', { otp: otp(otpSeed) });
assert.equal(authenticated.url.searchParams.get('workspace'), 'company', `Redirect expected after OTP at ${authenticated.url.pathname}`);
assert.equal(JSON.parse((await login('/v1/me')).html).patientId, account.patientId);
const logout = await login('/v1/auth/logout', { method: 'POST', headers: { 'X-Portal-Request': '1', Origin: portal } });
assert.equal(logout.response.status, 201);
assert.equal((await login('/v1/me')).response.status, 401);
console.log('PASS: recovery email, fresh sign-in required, old password refused, same OTP and patient ID, and logout');
