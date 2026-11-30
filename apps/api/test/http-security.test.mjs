import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseConnectionString } from '../../../dist/db.js';
import { createApp } from '../../../dist/http.js';
import { BrowserAuth, csrfAllowed, webAccessToken } from '../../../dist/web-auth.js';

const portal = 'https://portal.example.test';
const issuer = 'https://identity.example.test/realm';

function configure(context, settings) {
  const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function browserResponse() {
  const headers = new Map();
  return {
    headers,
    setHeader(name, value) { headers.set(name, value); },
    redirect(url) { headers.set('Location', url); },
  };
}

test('production database connections require TLS certificate and hostname validation', (context) => {
  const base = 'postgresql://test:placeholder@database.example.test/portal';
  const verified = `${base}?sslmode=verify-full&sslrootcert=/run/portal/rds-ca.pem`;
  configure(context, { NODE_ENV: 'production', DATABASE_URL: base, WORKER_DATABASE_URL: verified,
    NODE_TLS_REJECT_UNAUTHORIZED: '1' });
  for (const url of [base, `${base}?sslmode=require`, `${base}?sslmode=verify-full&sslmode=disable`,
    `${base}?sslmode=verify-full&host=%2Ftmp`]) {
    process.env.DATABASE_URL = url;
    assert.throws(() => databaseConnectionString('DATABASE_URL'), /requires PostgreSQL with sslmode=verify-full/);
  }
  assert.equal(databaseConnectionString('WORKER_DATABASE_URL'), verified);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  assert.throws(() => databaseConnectionString('WORKER_DATABASE_URL'), /sslmode=verify-full/);
  process.env.NODE_ENV = 'development';
  process.env.DATABASE_URL = base;
  assert.equal(databaseConnectionString('DATABASE_URL'), base);
});

test('HTTPS browser cookies are host-bound and writes require the portal origin', async (context) => {
  configure(context, {
    WEB_ORIGIN: portal,
    WEB_SESSION_KEY: '36'.repeat(32),
    WEB_OIDC_CLIENT_ID: 'test-web',
    OIDC_ISSUER: issuer,
    NODE_ENV: 'test',
  });
  const tokenEndpoint = `${issuer}/token`;
  const metadataEndpoint = `${issuer}/.well-known/openid-configuration`;
  const fetch = context.mock.method(globalThis, 'fetch', async (url) => {
    if (url === metadataEndpoint) return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: tokenEndpoint,
      authorization_response_iss_parameter_supported: true,
    });
    assert.equal(url, tokenEndpoint);
    return Response.json({ access_token: 'test-token', token_type: 'Bearer', expires_in: 600 });
  });

  const browserAuth = new BrowserAuth();
  const login = browserResponse();
  await browserAuth.login({ method: 'GET', query: {}, headers: {} }, login);
  const transactionHeader = login.headers.get('Set-Cookie');
  assert.match(transactionHeader, /^__Host-medical_login=[^;]+; Path=\/; Max-Age=300; HttpOnly; SameSite=Lax; Secure$/);
  const transaction = transactionHeader.split(';', 1)[0];
  const state = new URL(login.headers.get('Location')).searchParams.get('state');
  const query = { state, code: 'test-authorization-code' };
  const callback = { method: 'GET', headers: { cookie: transaction }, query };
  await assert.rejects(browserAuth.callback(callback, browserResponse()), { status: 401 });
  assert.equal(fetch.mock.calls.some(({ arguments: [url] }) => url === tokenEndpoint), false);

  const signedIn = browserResponse();
  await browserAuth.callback({ ...callback, query: { ...query, iss: issuer } }, signedIn);
  const sessionHeader = signedIn.headers.get('Set-Cookie').find((header) => header.startsWith('__Host-medical_session='));
  assert.match(sessionHeader, /^__Host-medical_session=[^;]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  const session = sessionHeader.split(';', 1)[0];
  assert.equal(webAccessToken({ headers: { cookie: session } }), 'test-token');
  assert.equal(webAccessToken({ headers: { cookie: `${session}; ${session}` } }), undefined);

  const headers = { cookie: session, 'x-portal-request': '1', origin: portal };
  assert.equal(csrfAllowed({ method: 'POST', headers }), true);
  assert.equal(csrfAllowed({ method: 'POST', headers: { ...headers, 'x-portal-request': undefined } }), false);
  assert.equal(csrfAllowed({
    method: 'POST', headers: { ...headers, origin: 'https://elsewhere.example.test', authorization: 'Bearer native-session' },
  }), false);
  assert.equal(csrfAllowed({ method: 'POST', headers: { cookie: transaction } }), false);
  assert.equal(csrfAllowed({ method: 'POST', headers: { authorization: 'Bearer native-session' } }), true);
  assert.equal(csrfAllowed({ method: 'GET', headers: { cookie: session } }), true);

  const logout = browserResponse();
  assert.deepEqual(browserAuth.logout(logout), { signedOut: true });
  const expired = logout.headers.get('Set-Cookie');
  assert.deepEqual(expired, ['medical_session', 'medical_login']
    .map((name) => `__Host-${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`));
});

test('OIDC entry points share a request budget and the API denies framing', async (context) => {
  configure(context, {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://portal:localtest@127.0.0.1:1/portal',
    OIDC_ISSUER: issuer,
    OIDC_JWKS_URL: `${issuer}/jwks`,
    OIDC_AUDIENCE: 'medical-api',
    OIDC_MFA_ACR: 'mfa',
    WEB_OIDC_GOOGLE_ENABLED: 'false',
    WEB_ORIGIN: portal,
  });
  const app = await createApp(true);
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  const browserOptions = { redirect: 'manual', headers: { Accept: 'text/html' } };
  const first = await fetch(`${origin}/v1/auth/google`, browserOptions);
  assert.equal(first.status, 302);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.headers.get('x-frame-options'), 'DENY');
  assert.match(first.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(first.headers.get('content-security-policy'), /connect-src 'self'/);
  for (let i = 1; i < 90; i += 1) {
    const response = await fetch(`${origin}/v1/auth/google`, browserOptions);
    assert.equal(response.status, 302);
    await response.body?.cancel();
  }
  const throttled = await fetch(`${origin}/v1/auth/login`, browserOptions);
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  assert.deepEqual(await throttled.json(), { statusCode: 429, message: 'Too many requests' });
  const options = await fetch(`${origin}/v1/auth/options`);
  assert.deepEqual(await options.json(), { google: false, selfService: true });
});
