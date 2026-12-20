import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as httpServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { test } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { PrismaPg } from '@prisma/adapter-pg';
import { createApp } from '../../../dist/http.js';
import { PrismaClient } from '../../../dist/generated/prisma/client.js';
import { ExtractionWorker, workerDatabase } from '../../../dist/extraction.js';
import { NotificationWorker } from '../../../dist/notification-worker.js';
import { safeImage, sha256 } from '../../../dist/storage.js';
import sharp from 'sharp';

async function listen(server, context) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  context.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

function captureMail(messages) {
  return tcpServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let data = null;
    socket.write('220 local test SMTP\r\n');
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === '.') {
            messages.push(data.join('\n'));
            data = null;
            socket.write('250 queued\r\n');
          } else data.push(line);
        } else if (line === 'DATA') {
          data = [];
          socket.write('354 End with .\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 Bye\r\n');
        } else socket.write('250 OK\r\n');
      }
    });
  });
}

test('membership and medical API on PostgreSQL, with signed identities and local SMTP', async (context) => {
  const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  const runtimeUrl = process.env.TEST_DATABASE_URL;
  assert.ok(ownerUrl && runtimeUrl, 'Set both test database URLs to an isolated migrated database');
  assert.notEqual(ownerUrl, runtimeUrl, 'Tests require the restricted runtime role');

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' };
  let issuer;
  let browserAccessToken;
  let challenge;
  const jwksPort = await listen(httpServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/realm/.well-known/openid-configuration') {
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/protocol/openid-connect/auth`, token_endpoint: `${issuer}/token` }));
      return;
    }
    if (req.url === '/realm/token') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      const verifier = params.get('code_verifier');
      if (params.get('code') !== 'browser-test' || !verifier || createHash('sha256').update(verifier).digest('base64url') !== challenge) {
        res.statusCode = 400;
        res.end('{}');
        return;
      }
      res.end(JSON.stringify({ access_token: browserAccessToken, token_type: 'Bearer', expires_in: 300 }));
      return;
    }
    res.end(JSON.stringify({ keys: [jwk] }));
  }), context);
  const messages = [];
  const smtpPort = await listen(captureMail(messages), context);
  issuer = `http://127.0.0.1:${jwksPort}/realm`;
  const imageDir = await mkdtemp(join(tmpdir(), 'medical-test-images-'));
  context.after(() => rm(imageDir, { recursive: true, force: true }));
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: runtimeUrl, OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: 'medical-api', OIDC_JWKS_URL: `${issuer}/jwks`, OIDC_MFA_ACR: 'mfa',
    SMTP_URL: `smtp://127.0.0.1:${smtpPort}`, SMTP_FROM: 'portal@example.test',
    WEB_SESSION_KEY: '29'.repeat(32), WEB_OIDC_CLIENT_ID: 'test-web', EMERGENCY_KEY: '17'.repeat(32), PRIVATE_UPLOAD_DIR: imageDir,
    WEB_OIDC_GOOGLE_ENABLED: 'false', EMERGENCY_PUBLIC_ENABLED: 'true',
  });
  const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: ownerUrl }) });
  const runtime = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl }) });
  context.after(async () => { await owner.$disconnect(); await runtime.$disconnect(); });
  const app = await createApp(true);
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  process.env.WEB_ORIGIN = origin;
  const base = `${origin}/v1`;
  const tag = randomUUID();

  function identity(name) {
    return { subject: `${tag}-${name}`, email: `${name}-${tag}@example.test` };
  }

  async function token(user, { mfa = false, verified = true, audience = 'medical-api', age = 0 } = {}) {
    return new SignJWT({ email: user.email, email_verified: verified, name: user.name, acr: mfa ? 'mfa' : 'password',
      auth_time: Math.floor(Date.now() / 1000) - age })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' }).setSubject(user.subject)
      .setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('5 minutes').sign(privateKey);
  }

  async function api(method, path, bearer, status, body) {
    const headers = {};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return json;
  }

  function lastCode() {
    const code = messages.at(-1)?.match(/^[\w-]{43}$/m)?.[0];
    assert.ok(code, 'Invitation code must be delivered via SMTP');
    return code;
  }

  const operator = identity('operator');
  const alice = identity('alice');
  const bob = identity('bob');
  const member = identity('member');
  const stranger = identity('stranger');
  const credentials = await Promise.all([operator, alice, bob, member, stranger].map((user, index) => token(user, { mfa: index < 3 })));
  const [ops, adminA, adminB, person, outsider] = credentials;

  await context.test('verified registration, wrong audience and anonymous access', async () => {
    await api('GET', '/health', null, 200);
    const contract = await api('GET', '/openapi.json', null, 200);
    assert.ok(contract.paths['/invitations/accept'].post);
    await api('GET', '/me', null, 401);
    await api('POST', '/individuals/register', await token(alice, { verified: false }), 401);
    await api('POST', '/individuals/register', await token(alice, { audience: 'other-client' }), 401);
    for (const bearer of credentials) await api('POST', '/individuals/register', bearer, 201);
    const account = await api('POST', '/individuals/register', person, 201);
    assert.equal((await api('GET', '/me', person, 200)).patientId, account.patientId);
    await api('POST', '/company-requests', person, 400, { name: 'Good name', role: 'ADMIN' });
    await owner.user.update({ where: { subject: operator.subject }, data: { platformRole: 'OPERATOR' } });
  });

  await context.test('doctor permissions and assignments require operator MFA and isolate patients', async () => {
    const doctorIdentity = identity('doctor');
    const doctorToken = await token(doctorIdentity, { mfa: true });
    const doctor = await api('POST', '/individuals/register', doctorToken, 201);
    const patient = await api('GET', '/me', person, 200);
    const unrelated = await api('GET', '/me', outsider, 200);
    const doctorPath = `/operations/doctors/${doctor.id}`;
    const assignmentPath = `${doctorPath}/patients/${patient.patientId}/state`;
    await api('GET', '/doctor/patients', null, 401);
    await api('GET', '/doctor/patients', doctorToken, 403);
    await api('POST', `${doctorPath}/state`, adminA, 403, { enabled: true });
    await api('POST', `${doctorPath}/state`, await token(operator), 403, { enabled: true });
    await api('POST', `${doctorPath}/state`, ops, 201, { enabled: true });
    await api('POST', assignmentPath, adminA, 403, { active: true });
    await api('POST', assignmentPath, ops, 201, { active: true });
    await api('POST', assignmentPath, ops, 201, { active: true });
    const assignments = await api('GET', '/doctor/patients', doctorToken, 200);
    assert.deepEqual(assignments.map(({ patientId }) => patientId), [patient.patientId]);
    assert.ok(!assignments.some(({ patientId }) => patientId === unrelated.patientId));
    await api('GET', '/doctor/patients', await token(doctorIdentity), 403);
    await api('GET', '/doctor/patients', adminA, 403);
    assert.equal(await runtime.doctorAssignment.count(), 0);
    await api('POST', assignmentPath, ops, 201, { active: false });
    assert.deepEqual(await api('GET', '/doctor/patients', doctorToken, 200), []);
    await api('POST', assignmentPath, ops, 201, { active: true });
    await api('POST', `${doctorPath}/state`, ops, 201, { enabled: false });
    await api('GET', '/doctor/patients', doctorToken, 403);
    await api('POST', `${doctorPath}/state`, ops, 201, { enabled: true });
    assert.deepEqual(await api('GET', '/doctor/patients', doctorToken, 200), []);
    const clinicalIdentity = identity('doctor-patient');
    const clinicalToken = await token(clinicalIdentity);
    const clinical = await api('POST', '/individuals/register', clinicalToken, 201);
    const clinicalPath = `/doctor/patients/${clinical.patientId}`;
    const clinicalAssignment = `${doctorPath}/patients/${clinical.patientId}/state`;
    const document = await owner.document.create({ data: { patientId: clinical.patientId, kind: 'PRESCRIPTION',
      status: 'REVIEW', objectKey: `fixture-${tag}-approve`, sha256: 'a'.repeat(64) } });
    const reject = await owner.document.create({ data: { patientId: clinical.patientId, kind: 'LAB_REPORT',
      status: 'REVIEW', objectKey: `fixture-${tag}-reject`, sha256: 'b'.repeat(64) } });
    await api('GET', `${clinicalPath}/documents`, doctorToken, 404);
    await api('POST', clinicalAssignment, ops, 201, { active: true });
    assert.equal((await api('GET', `${clinicalPath}/documents`, doctorToken, 200)).length, 2);
    await api('GET', `/doctor/patients/${unrelated.patientId}/documents`, doctorToken, 404);
    await api('POST', `${clinicalPath}/documents/${document.id}/approve`, outsider, 403, { version: 0, rows: [{ kind: 'MEDICATION', title: 'Synthetic medicine' }] });
    assert.equal((await api('POST', `${clinicalPath}/documents/${document.id}/approve`, doctorToken, 201,
      { version: 0, rows: [{ kind: 'MEDICATION', title: 'Synthetic medicine' }] })).status, 'APPROVED');
    assert.equal((await api('POST', `${clinicalPath}/documents/${reject.id}/reject`, doctorToken, 201, { version: 0 })).status, 'REJECTED');
    await api('POST', `${clinicalPath}/messages`, doctorToken, 201, { message: 'Synthetic doctor reply' });
    assert.equal((await api('GET', '/me/doctor-messages', clinicalToken, 200))[0].message, 'Synthetic doctor reply');
    assert.deepEqual(await api('GET', '/me/doctor-messages', outsider, 200), []);
    await api('POST', clinicalAssignment, ops, 201, { active: false });
    await api('POST', `${clinicalPath}/messages`, doctorToken, 404, { message: 'Denied' });
    const request = await api('POST', '/me/support', clinicalToken, 201, { kind: 'HELP', message: 'Synthetic request' });
    await api('POST', `/operations/support/${request.id}/messages`, doctorToken, 403, { message: 'Denied' });
    await api('POST', `/operations/support/${request.id}/messages`, ops, 201, { message: 'Synthetic support reply' });
    assert.equal((await api('GET', `/me/support/${request.id}/messages`, clinicalToken, 200))[0].message, 'Synthetic support reply');
    await api('GET', `/me/support/${request.id}/messages`, outsider, 404);
    const installationId = randomUUID();
    const initialToken = `synthetic-test-device-${randomUUID()}`;
    const rotatedToken = `synthetic-rotated-device-${randomUUID()}`;
    await api('POST', '/me/devices', null, 401, { installationId, token: initialToken, platform: 'android' });
    await api('POST', '/me/devices', clinicalToken, 201, { installationId, token: initialToken, platform: 'android' });
    await api('POST', '/me/devices', clinicalToken, 201, { installationId, token: rotatedToken, platform: 'android' });
    await api('DELETE', `/me/devices/${installationId}`, outsider, 200);
    assert.equal((await owner.deviceToken.findUniqueOrThrow({ where: { installationId } })).token, rotatedToken);
    assert.equal(await owner.deviceToken.count({ where: { installationId } }), 1);
    await api('POST', '/me/notification-preferences', clinicalToken, 201, { type: 'document_rejected', enabled: false });
    const notifications = await api('GET', '/me/notifications', clinicalToken, 200);
    assert.deepEqual(new Set(notifications.map(({ type }) => type)), new Set(['document_approved', 'document_rejected', 'doctor_reply', 'support_reply']));
    const approvalNotice = notifications.find(({ type }) => type === 'document_approved');
    assert.equal(approvalNotice.resourceId, document.id);
    await api('GET', `/me/notifications/${approvalNotice.id}`, outsider, 404);
    await api('POST', `/me/notifications/${approvalNotice.id}/read`, outsider, 404, {});
    assert.ok((await api('POST', `/me/notifications/${approvalNotice.id}/read`, clinicalToken, 201, {})).readAt);
    const pushDb = workerDatabase();
    const delivered = [];
    try {
      const push = new NotificationWorker(pushDb, async (token, data) => {
        delivered.push({ token, data });
        return 'synthetic-fcm-id';
      });
      for (let index = 0; index < 100 && await push.tick(); index++) { /* drain due messages */ }
      assert.deepEqual(new Set(delivered.map(({ data }) => data.type)), new Set(['document_approved', 'doctor_reply', 'support_reply']));
      assert.ok(delivered.every(({ token, data }) => token === rotatedToken && Object.keys(data).sort().join(',') === 'eventId,type'));
      assert.equal(await push.tick(), false);
      const deletedNotice = await owner.notification.create({ data: { userId: clinical.id, type: 'doctor_reply', resourceId: document.id,
        eventKey: `expired-${tag}`, availableAt: new Date(Date.now() - 91 * 86_400_000) } });
      await push.cleanup();
      assert.equal(await owner.notification.findUnique({ where: { id: deletedNotice.id } }), null);
    } finally { await pushDb.$disconnect(); }
    await api('DELETE', `/me/devices/${installationId}`, clinicalToken, 200);
    assert.equal(await owner.deviceToken.findUnique({ where: { installationId } }), null);
  });

  await context.test('browser sign-in uses PKCE, verifies state, and enforces CSRF', async () => {
    browserAccessToken = person;
    const login = await fetch(`${base}/auth/login?mode=individual`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const authorization = new URL(login.headers.get('location'));
    challenge = authorization.searchParams.get('code_challenge');
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorization.searchParams.get('prompt'), 'login');
    const companyLogin = await fetch(`${base}/auth/login?mode=company`, { redirect: 'manual' });
    const companyAuthorization = new URL(companyLogin.headers.get('location'));
    assert.equal(companyAuthorization.searchParams.get('acr_values'), 'mfa');
    assert.equal(companyAuthorization.searchParams.get('max_age'), '0');
    const state = authorization.searchParams.get('state');
    const loginCookie = login.headers.getSetCookie()[0].split(';', 1)[0];
    const callback = (stateValue) => fetch(`${base}/auth/callback?code=browser-test&state=${stateValue}`, {
      redirect: 'manual', headers: { Cookie: loginCookie },
    });
    assert.equal((await callback('wrong-state')).status, 401);
    const browserError = await fetch(`${base}/auth/callback?error=access_denied`, {
      redirect: 'manual', headers: { Accept: 'text/html', Cookie: loginCookie },
    });
    assert.equal(browserError.headers.get('location'), '/login?error=callback');
    const result = await callback(state);
    assert.equal(result.status, 302);
    const sessionCookie = result.headers.getSetCookie().find((item) => item.startsWith('medical_session='));
    assert.ok(sessionCookie.includes('HttpOnly') && !sessionCookie.includes(person));
    const cookie = sessionCookie.split(';', 1)[0];
    assert.equal((await fetch(`${base}/me`, { headers: { Cookie: cookie } })).status, 200);
    const write = (requestOrigin) => fetch(`${base}/individuals/register`, { method: 'POST',
      headers: { Cookie: cookie, Origin: requestOrigin, 'X-Portal-Request': '1' },
    });
    assert.equal((await write('http://another.example')).status, 403);
    assert.equal((await write(origin)).status, 201);
  });

  await context.test('registration and recovery use OIDC transactions and Google is optional', async () => {
    const browserStart = (path) => fetch(`${base}/auth/${path}`, { redirect: 'manual' });
    const registration = await browserStart('register?mode=operations');
    const authorization = new URL(registration.headers.get('location'));
    assert.equal(authorization.searchParams.get('prompt'), 'create');
    assert.equal(authorization.searchParams.get('acr_values'), null);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    challenge = authorization.searchParams.get('code_challenge');
    const registrant = { ...identity('registrant'), name: 'ندى حسن' };
    browserAccessToken = await token(registrant);
    const callback = await fetch(`${base}/auth/callback?code=browser-test&state=${authorization.searchParams.get('state')}`, {
      redirect: 'manual', headers: { Cookie: registration.headers.getSetCookie()[0].split(';', 1)[0] },
    });
    assert.equal(callback.headers.get('location'), '/?workspace=individual');
    const account = await api('POST', '/individuals/register', browserAccessToken, 201);
    assert.equal(account.name, registrant.name);
    assert.equal((await api('GET', '/me', browserAccessToken, 200)).name, registrant.name);
    await api('GET', '/operations/company-requests', browserAccessToken, 403);

    const recovery = new URL((await browserStart('recover')).headers.get('location'));
    assert.equal(recovery.pathname, '/realm/protocol/openid-connect/forgot-credentials');
    assert.equal(recovery.searchParams.get('code_challenge_method'), 'S256');
    assert.equal((await api('GET', '/auth/options', null, 200)).google, false);
    assert.equal((await browserStart('google')).status, 503);
    process.env.WEB_OIDC_GOOGLE_ENABLED = 'true';
    try {
      assert.equal((await api('GET', '/auth/options', null, 200)).google, true);
      const google = new URL((await browserStart('google?mode=company&stepup=1')).headers.get('location'));
      assert.equal(google.searchParams.get('kc_idp_hint'), 'google');
      assert.equal(google.searchParams.get('acr_values'), null);
      assert.equal(google.searchParams.get('code_challenge_method'), 'S256');
    } finally {
      process.env.WEB_OIDC_GOOGLE_ENABLED = 'false';
    }
  });

  await context.test('managed accounts hide and block self-service while password sign-in stays available', async () => {
    process.env.IDENTITY_SMTP_PROVIDER = 'disabled';
    process.env.WEB_OIDC_GOOGLE_ENABLED = 'true';
    try {
      assert.deepEqual(await api('GET', '/auth/options', null, 200), { google: false, selfService: false });
      for (const path of ['register', 'recover']) {
        const url = `${base}/auth/${path}`;
        const response = await fetch(url, { redirect: 'manual', headers: { Accept: 'text/html' } });
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('location'), '/login?error=managed');
        assert.deepEqual(response.headers.getSetCookie(), []);
        assert.equal((await fetch(url, { redirect: 'manual' })).status, 503);
      }
      assert.equal((await fetch(`${base}/auth/login`, { redirect: 'manual' })).status, 302);
    } finally {
      delete process.env.IDENTITY_SMTP_PROVIDER;
      process.env.WEB_OIDC_GOOGLE_ENABLED = 'false';
    }
  });

  let companyA;
  let companyB;

  await context.test('two company activations require operator and fresh admin MFA', async () => {
    companyA = await api('POST', '/company-requests', adminA, 201, { name: 'شركة ألف التجريبية' });
    companyB = await api('POST', '/company-requests', adminB, 201, { name: 'شركة باء التجريبية' });
    assert.equal(companyA.status, 'PENDING');
    assert.deepEqual((await api('GET', '/company-requests', adminA, 200)).map(({ id }) => id), [companyA.id]);
    await api('GET', '/operations/company-requests', adminA, 403);
    await api('POST', `/operations/companies/${companyA.id}/activate`, await token(operator, { mfa: true, age: 400 }), 403);
    const issued = await api('POST', `/operations/companies/${companyA.id}/activate`, ops, 201);
    assert.ok(!Object.hasOwn(issued, 'tokenHash') && !Object.hasOwn(issued, 'token'));
    assert.ok((await api('GET', '/operations/company-requests', ops, 200)).some((item) => item.id === companyA.id));
    await api('POST', '/invitations/accept', await token(alice), 403, { token: lastCode() });
    await api('POST', '/invitations/accept', adminA, 201, { token: lastCode() });
    assert.ok(!(await api('GET', '/operations/company-requests', ops, 200)).some((item) => item.id === companyA.id));
    await api('POST', `/operations/companies/${companyB.id}/activate`, ops, 201);
    await api('POST', '/invitations/accept', adminB, 201, { token: lastCode() });
    assert.deepEqual((await api('GET', '/company-workspace', adminA, 200)).map(({ companyId }) => companyId), [companyA.id]);
    assert.deepEqual((await api('GET', '/company-workspace', adminB, 200)).map(({ companyId }) => companyId), [companyB.id]);
  });

  await context.test('tenant isolation, replay prevention, expiration and immediate access revocation', async () => {
    const routeA = `/companies/${companyA.id}`;
    const routeB = `/companies/${companyB.id}`;
    const originalProfile = (await api('GET', '/me', person, 200)).patientId;
    await api('GET', `${routeB}/memberships`, adminA, 404);
    await api('POST', `${routeB}/invitations`, adminA, 404, { email: member.email });
    await api('GET', `${routeA}/memberships`, await token(stranger, { mfa: true }), 404);
    await api('POST', `${routeA}/invitations`, adminA, 201, { email: member.email });
    const replacedCode = lastCode();
    await api('POST', `${routeA}/invitations`, adminA, 201, { email: member.email });
    const code = lastCode();
    await api('POST', '/invitations/accept', person, 404, { token: replacedCode });
    await api('POST', '/invitations/accept', outsider, 404, { token: code });
    const membership = await api('POST', '/invitations/accept', person, 201, { token: code });
    await api('POST', '/invitations/accept', person, 404, { token: code });
    await api('POST', `${routeB}/invitations`, adminB, 201, { email: member.email });
    const secondCode = lastCode();
    await api('POST', '/invitations/accept', person, 409, { token: secondCode });
    await api('POST', `${routeB}/memberships/${membership.id}/end`, adminB, 404);
    assert.equal((await api('GET', '/me', person, 200)).membership.companyId, companyA.id);
    await api('POST', `${routeA}/memberships/${membership.id}/end`, adminA, 201);
    const independent = await api('GET', '/me', person, 200);
    assert.equal(independent.membership, null);
    assert.equal(independent.patientId, originalProfile);
    await api('POST', '/invitations/accept', person, 201, { token: secondCode });

    const expiring = await api('POST', `${routeA}/invitations`, adminA, 201, { email: stranger.email });
    await owner.invitation.update({ where: { id: expiring.id }, data: { expiresAt: new Date(0) } });
    await api('POST', '/invitations/accept', outsider, 404, { token: lastCode() });
    await owner.user.update({ where: { subject: alice.subject }, data: { disabledAt: new Date() } });
    await api('GET', `${routeA}/memberships`, adminA, 403);
    await assert.rejects(runtime.$executeRaw`UPDATE "AuditEvent" SET action = 'changed' WHERE false`);
    await assert.rejects(runtime.$executeRaw`UPDATE "User" SET "platformRole" = 'OPERATOR' WHERE false`);
  });

  await context.test('medical RLS, verified upload, worker review and immediate QR revocation', async () => {
    assert.ok(process.env.WORKER_DATABASE_URL, 'Set WORKER_DATABASE_URL to the restricted worker login');
    const workerDb = workerDatabase();
    context.after(() => workerDb.$disconnect());
    const auth = await token(member, { mfa: true });
    const companyRoute = `/companies/${companyB.id}`;
    await api('POST', `${companyRoute}/invitations`, adminB, 201, { email: stranger.email });
    const coworkerMembership = await api('POST', '/invitations/accept', outsider, 201, { token: lastCode() });
    const [patient, sameCompanyPatient] = await Promise.all([
      api('GET', '/me', person, 200),
      api('GET', '/me', outsider, 200),
    ]);
    assert.equal(patient.membership.companyId, companyB.id);
    assert.equal(sameCompanyPatient.membership.companyId, companyB.id);
    assert.notEqual(patient.patientId, sameCompanyPatient.patientId);
    const allergy = await api('POST', '/me/medical-entries', person, 201, { kind: 'ALLERGY', title: 'حساسية تجريبية' });
    await api('POST', '/me/medical-entries', person, 400, { kind: 'ALLERGY', title: 'Example', occurredOn: '2026-02-30' });
    assert.deepEqual((await api('GET', '/me/medical-entries', adminB, 200)).items, []);
    assert.deepEqual(await runtime.medicalEntry.findMany(), [], 'Row-level security needs explicit ownership scope');
    await assert.rejects(workerDb.medicalEntry.findMany(), 'OCR worker must have no timeline access');

    const image = await sharp({ create: { width: 72, height: 72, channels: 3, background: 'white' } }).png().toBuffer();
    process.env.OCR_PROVIDER = 'mock';
    process.env.OCR_MOCK_FIXTURE_SHA256 = sha256(await safeImage(image, 'image/png'));
    const worker = new ExtractionWorker(workerDb);
    async function upload(bytes, status) {
      const response = await fetch(`${base}/me/documents?kind=LAB_REPORT`, { method: 'POST',
        headers: { authorization: `Bearer ${person}`, 'content-type': 'image/png' }, body: bytes });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    }
    await upload(Buffer.from('not an image'), 400);
    const document = await upload(image, 201);
    assert.equal(document.status, 'QUEUED');
    assert.equal((await upload(image, 201)).id, document.id);
    await api('GET', `/me/documents/${document.id}/image`, adminB, 404);
    await api('GET', `/me/documents/${document.id}/image`, outsider, 404);
    await api('POST', `/me/extractions/${document.id}/reject`, outsider, 404, { version: 0 });
    const original = await fetch(`${base}/me/documents/${document.id}/image`, { headers: { authorization: `Bearer ${person}` } });
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-type'), 'image/jpeg');
    for (let i = 0; i < 10; i++) {
      if ((await api('GET', '/me/documents', person, 200))[0].status === 'REVIEW') break;
      await worker.tick();
    }
    const draft = (await api('GET', '/me/documents', person, 200))[0];
    assert.equal(draft.status, 'REVIEW');
    assert.equal(draft.draft.rows[0].details.unit, 'g/dL');
    assert.equal((await api('GET', '/me/medical-entries', person, 200)).items.length, 1);
    const approval = { version: draft.version, rows: [{ kind: 'LAB_RESULT', title: 'فحص تجريبي', details: { value: '12.7', unit: 'g/dL' } }] };
    assert.deepEqual(await api('GET', '/me/documents', adminB, 200), []);
    await api('POST', `/me/extractions/${document.id}/approve`, adminB, 404, approval);
    await api('POST', `/me/extractions/${document.id}/approve`, outsider, 404, approval);
    assert.equal((await api('GET', '/me/documents', person, 200))[0].status, 'REVIEW');
    await api('POST', `/me/extractions/${document.id}/approve`, person, 201, approval);
    await api('POST', `/me/extractions/${document.id}/approve`, person, 201, approval);
    const rows = (await api('GET', '/me/medical-entries', person, 200)).items;
    assert.equal(rows.length, 2);
    const approvedResult = rows.find((row) => row.kind === 'LAB_RESULT');
    assert.equal(approvedResult.details.value, '12.7');
    assert.equal(approvedResult.documentId, document.id);
    assert.deepEqual((await api('GET', '/me/medical-entries', adminB, 200)).items, []);
    assert.deepEqual((await api('GET', '/me/medical-entries', outsider, 200)).items, []);
    await api('POST', '/me/medical-entries/export', person, 403, {});
    await api('POST', '/me/medical-entries/export', await token(member, { mfa: true, age: 400 }), 403, {});
    const exported = await api('POST', '/me/medical-entries/export', auth, 201, {});
    assert.deepEqual(exported.entries, rows);
    assert.deepEqual((await api('POST', '/me/medical-entries/export', await token(stranger, { mfa: true }), 201, {})).entries, []);
    assert.ok((await api('GET', '/me/activity', person, 200)).some(({ action }) => action === 'medical.timeline.exported'));
    await api('POST', `${companyRoute}/memberships/${coworkerMembership.id}/end`, adminB, 201);

    const selection = { ids: [allergy.id], name: '<اسم تجريبي>', consent: true };
    await api('POST', '/me/emergency', person, 403, selection);
    await api('POST', '/me/emergency', auth, 400, { ...selection, ids: [rows.find((row) => row.kind === 'LAB_RESULT').id] });
    await api('POST', '/me/emergency', adminB, 400, selection);
    const card = await api('POST', '/me/emergency', auth, 201, selection);
    const cardUrl = new URL(card.url);
    assert.equal(`${cardUrl.origin}${cardUrl.pathname}${cardUrl.search}`, `${origin}/e`);
    assert.match(cardUrl.hash, /^#[\w-]{43}$/);
    const codeOf = (url) => new URL(url).hash.slice(1);
    const landing = await fetch(cardUrl);
    assert.equal(landing.status, 200);
    assert.equal(landing.headers.get('cache-control'), 'no-store');
    assert.equal(landing.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(landing.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    const html = await landing.text();
    assert.match(html, /id="root"/);
    assert.ok(!html.includes(codeOf(card.url)) && !html.includes(allergy.title));
    const publicCard = await api('POST', '/emergency/lookup', null, 201, { token: codeOf(card.url) });
    assert.deepEqual(publicCard.summary.entries.map((row) => row.kind), ['ALLERGY']);
    assert.deepEqual(Object.keys(publicCard).sort(), ['publishedAt', 'summary']);
    const updated = { ...selection, name: 'اسم تجريبي جديد' };
    assert.equal((await api('POST', '/me/emergency', auth, 201, updated)).url, card.url);
    assert.equal((await api('POST', '/emergency/lookup', null, 201, { token: codeOf(card.url) })).summary.name, updated.name);
    const reprint = await api('GET', '/me/emergency', person, 200);
    assert.equal(reprint.url, card.url);
    try {
      process.env.EMERGENCY_PUBLIC_ENABLED = 'false';
      await api('POST', '/emergency/lookup', null, 503, { token: codeOf(card.url) });
    } finally {
      process.env.EMERGENCY_PUBLIC_ENABLED = 'true';
    }
    const rotated = await api('POST', '/me/emergency', auth, 201, { ...updated, rotate: true });
    assert.notEqual(card.url, rotated.url);
    await api('POST', '/emergency/lookup', null, 404, { token: codeOf(card.url) });
    await api('POST', '/me/emergency/revoke', person, 201, {});
    await api('POST', '/emergency/lookup', null, 404, { token: codeOf(rotated.url) });
  });

  await context.test('personal planning, record filters and organization settings remain isolated', async () => {
    const routeB = `/companies/${companyB.id}`;
    const branding = { portalLabel: 'مساحة شركة باء', supportEmail: 'support@example.test', accentColor: '#317a73' };
    await api('GET', `/companies/${companyA.id}/overview`, adminB, 404);
    await api('POST', `/companies/${companyA.id}/settings`, adminB, 404, branding);
    await api('POST', `${routeB}/settings`, await token(bob, { mfa: true, age: 400 }), 403, branding);
    await api('POST', `${routeB}/settings`, adminB, 400, { ...branding, accentColor: 'transparent' });
    await api('POST', `${routeB}/settings`, adminB, 201, branding);
    const organization = await api('GET', `${routeB}/overview`, adminB, 200);
    assert.equal(organization.active, 1);
    assert.equal(organization.company.portalLabel, branding.portalLabel);
    assert.ok(organization.activity.some((event) => event.action === 'company.settings.updated'));
    assert.equal((await api('GET', '/me', person, 200)).membership.company.supportEmail, branding.supportEmail);

    const task = await api('POST', '/me/tasks', person, 201, { title: 'موعد متابعة تجريبي', kind: 'APPOINTMENT', dueAt: '2030-01-01T12:00:00+02:00' });
    assert.equal(task.dueAt, '2030-01-01T10:00:00.000Z');
    assert.equal((await api('GET', '/me/tasks', person, 200)).open[0].id, task.id);
    assert.deepEqual(await api('GET', '/me/tasks', adminB, 200), { open: [], completed: [] });
    assert.deepEqual(await runtime.personalTask.findMany(), []);
    await api('POST', `/me/tasks/${task.id}/state`, adminB, 404, { completed: true });
    await api('POST', `/me/tasks/${task.id}/state`, person, 201, { completed: true });
    await api('POST', `/me/tasks/${task.id}/state`, person, 201, { completed: true });
    const events = await api('GET', '/me/activity', person, 200);
    assert.equal(events.filter((event) => event.action === 'medical.task.completed').length, 1);
    assert.ok(events.some((event) => event.action === 'medical.emergency.scanned'));
    assert.ok(!(await api('GET', '/me/activity', adminB, 200)).some((event) => event.action === 'medical.emergency.scanned'));
    await api('POST', `/me/tasks/${task.id}/state`, person, 201, { completed: false });
    const overview = await api('GET', '/me/overview', person, 200);
    assert.equal(overview.openTasks, 1);
    assert.equal(overview.entries.ALLERGY, 1);
    assert.equal(overview.documents.APPROVED, 1);
    const search = (q, kind) => `/me/medical-entries?${new URLSearchParams({ q, kind })}`;
    assert.equal((await api('GET', search('حساسية', 'ALLERGY'), person, 200)).items.length, 1);
    assert.equal((await api('GET', search('حساسية', 'LAB_RESULT'), person, 200)).items.length, 0);
    assert.equal((await api('GET', search('%', 'ALLERGY'), person, 200)).items.length, 0);
  });

  await context.test('medical corrections and archive changes preserve the source and revoke only affected cards', async () => {
    const fresh = await token(member, { mfa: true });
    const timeline = '/me/medical-entries';
    const original = (await api('GET', timeline, person, 200)).items.find((entry) => entry.documentId);
    const correction = { kind: original.kind, title: 'نتيجة مصححة', details: { value: '12.8', unit: 'g/dL' }, version: original.version };
    await api('POST', `${timeline}/${original.id}/edit`, adminB, 404, correction);
    const edited = await api('POST', `${timeline}/${original.id}/edit`, person, 201, correction);
    assert.equal(edited.documentId, original.documentId);
    assert.equal(edited.version, original.version + 1);
    assert.ok(edited.editedAt);
    await api('POST', `${timeline}/${original.id}/edit`, person, 409, correction);

    const entry = await api('POST', timeline, person, 201, { kind: 'CONDITION', title: 'حالة تجريبية' });
    const selection = { ids: [entry.id], versions: [entry.version], consent: true };
    const card = await api('POST', '/me/emergency', fresh, 201, selection);
    const lookup = (url, status) => api('POST', '/emergency/lookup', null, status, { token: new URL(url).hash.slice(1) });
    await api('POST', `${timeline}/${entry.id}/archive`, outsider, 404, { version: 0, archived: true });
    const archived = await api('POST', `${timeline}/${original.id}/archive`, person, 201, { version: edited.version, archived: true });
    assert.ok(archived.archivedAt);
    assert.equal((await api('GET', '/me/emergency', person, 200)).url, card.url);
    assert.ok(!(await api('GET', timeline, person, 200)).items.some(({ id }) => id === archived.id));
    assert.deepEqual((await api('GET', `${timeline}?archived=1`, outsider, 200)).items, []);
    assert.equal((await api('GET', `${timeline}?archived=1`, person, 200)).items[0].id, archived.id);
    const restored = await api('POST', `${timeline}/${original.id}/archive`, person, 201, { version: archived.version, archived: false });
    assert.equal(restored.archivedAt, null);
    const changed = await api('POST', `${timeline}/${entry.id}/edit`, person, 201, { kind: entry.kind, title: 'حالة مصححة', version: entry.version });
    await lookup(card.url, 404);
    await api('POST', '/me/emergency', fresh, 409, selection);
    const corrected = await api('POST', '/me/emergency', fresh, 201, { ...selection, versions: [changed.version] });
    assert.equal((await lookup(corrected.url, 201)).summary.entries[0].title, changed.title);
    const removed = await api('POST', `${timeline}/${entry.id}/archive`, person, 201, { version: changed.version, archived: true });
    await lookup(corrected.url, 404);
    await api('POST', '/me/emergency', fresh, 400, { ...selection, versions: [removed.version] });
  });

  await context.test('manual invitations and separate employee QR pages work without sending email', async () => {
    const manager = identity('manual-manager');
    const first = identity('first-employee');
    const second = identity('second-employee');
    const [managerToken, firstToken, secondToken] = await Promise.all([manager, first, second].map((user) => token(user, { mfa: true })));
    for (const bearer of [managerToken, firstToken, secondToken]) await api('POST', '/individuals/register', bearer, 201);
    const mailBefore = messages.length;
    const company = await api('POST', '/company-requests', managerToken, 201, { name: 'شركة الدعوات المباشرة' });
    const adminCode = await api('POST', `/operations/companies/${company.id}/activate`, ops, 201, { delivery: 'manual' });
    assert.match(adminCode.token, /^[\w-]{43}$/);
    await api('POST', '/invitations/accept', managerToken, 201, { token: adminCode.token });
    const path = `/companies/${company.id}/invitations`;
    const request = { email: first.email, delivery: 'manual' };
    await api('POST', path, adminB, 404, request);
    await api('POST', path, await token(manager, { mfa: true, age: 400 }), 403, request);
    const revoked = await api('POST', path, managerToken, 201, request);
    const list = await api('GET', path, managerToken, 200);
    assert.ok(list.every((item) => !Object.hasOwn(item, 'token') && !Object.hasOwn(item, 'tokenHash')));
    await api('POST', `${path}/${revoked.id}/revoke`, adminB, 404);
    assert.ok((await api('POST', `${path}/${revoked.id}/revoke`, managerToken, 201)).revokedAt);
    await api('POST', '/invitations/accept', firstToken, 404, { token: revoked.token });

    for (const [user, bearer, title] of [[first, firstToken, 'موظف ألف'], [second, secondToken, 'موظف باء']]) {
      const invitation = await api('POST', path, managerToken, 201, { email: user.email, delivery: 'manual' });
      await api('POST', '/invitations/accept', managerToken, 404, { token: invitation.token });
      await api('POST', '/invitations/accept', bearer, 201, { token: invitation.token });
      await api('POST', '/invitations/accept', bearer, 404, { token: invitation.token });
      const entry = await api('POST', '/me/medical-entries', bearer, 201, { kind: 'ALLERGY', title });
      const card = await api('POST', '/me/emergency', bearer, 201, { ids: [entry.id], versions: [entry.version], consent: true });
      assert.equal(new URL(card.url).pathname, '/e');
      const publicCard = await api('POST', '/emergency/lookup', null, 201, { token: new URL(card.url).hash.slice(1) });
      assert.deepEqual(publicCard.summary.entries.map((row) => row.title), [title]);
      assert.equal((await api('GET', '/me', bearer, 200)).membership.companyId, company.id);
    }
    const firstCard = await api('GET', '/me/emergency', firstToken, 200);
    const secondCard = await api('GET', '/me/emergency', secondToken, 200);
    assert.notEqual(firstCard.url, secondCard.url);
    assert.deepEqual(await api('GET', '/me/emergency', managerToken, 200), { active: false });
    await api('POST', '/me/emergency/revoke', firstToken, 201, {});
    await api('POST', '/emergency/lookup', null, 404, { token: new URL(firstCard.url).hash.slice(1) });
    await api('POST', '/emergency/lookup', null, 201, { token: new URL(secondCard.url).hash.slice(1) });
    assert.equal(messages.length, mailBefore);
  });

  await context.test('profile, data requests and platform account actions enforce their own permissions', async () => {
    const memberIdentity = identity('support-member');
    const bearer = await token(memberIdentity);
    const account = await api('POST', '/individuals/register', bearer, 201);
    const name = 'اسم عرض تجريبي';
    await api('POST', '/me/account', bearer, 400, { displayName: name, email: 'another@example.test' });
    await api('POST', '/me/account', bearer, 201, { displayName: name });
    assert.equal((await api('GET', '/me', bearer, 200)).name, name);
    const request = await api('POST', '/me/support', bearer, 201, { kind: 'DELETION', message: 'طلب بيانات تجريبي' });
    assert.equal(request.status, 'OPEN');
    assert.deepEqual(await api('GET', '/me/support', outsider, 200), []);
    assert.deepEqual(await runtime.supportRequest.findMany(), []);
    await api('GET', '/operations/support', adminB, 403);
    await api('GET', '/operations/accounts', bearer, 403);
    assert.ok((await api('GET', '/operations/support', ops, 200)).some(({ id }) => id === request.id));
    const requestState = `/operations/support/${request.id}/state`;
    await api('POST', requestState, adminB, 403, { status: 'RESOLVED' });
    const stale = await token(operator, { mfa: true, age: 400 });
    await api('POST', requestState, stale, 403, { status: 'IN_PROGRESS' });
    assert.equal((await api('POST', requestState, ops, 201, { status: 'IN_PROGRESS' })).status, 'IN_PROGRESS');
    assert.equal((await api('POST', requestState, ops, 201, { status: 'RESOLVED' })).status, 'RESOLVED');
    await api('POST', requestState, ops, 201, { status: 'RESOLVED' });
    assert.equal((await api('GET', '/me/support', bearer, 200))[0].status, 'RESOLVED');

    const list = await api('GET', `/operations/accounts?${new URLSearchParams({ q: memberIdentity.email })}`, ops, 200);
    assert.deepEqual(list.map(({ id }) => id), [account.id]);
    const state = `/operations/accounts/${account.id}/state`;
    await api('POST', state, stale, 403, { disabled: true });
    await api('POST', state, ops, 201, { disabled: true });
    await api('GET', '/me', bearer, 403);
    await api('POST', state, ops, 201, { disabled: false });
    await api('POST', '/individuals/register', bearer, 403);
    const events = await api('GET', '/operations/activity', ops, 200);
    assert.ok(events.some(({ action, resourceId }) => action === 'platform.account.disabled' && resourceId === account.id));
    const caseEvents = events.filter(({ action, resourceId }) => action === 'support.status.changed' && resourceId === request.id);
    const operatorAccount = await owner.user.findUniqueOrThrow({ where: { subject: operator.subject } });
    assert.equal(caseEvents.length, 2);
    assert.ok(caseEvents.every(({ actorId }) => actorId === operatorAccount.id));
    assert.ok(!JSON.stringify(caseEvents).includes(request.message));
    assert.ok(events.every(({ action }) => !action.startsWith('medical.')));
  });

  await context.test('public help pages and secure account actions use their expected routes', async () => {
    for (const [path, status] of [['/privacy', 200], ['/support', 200], ['/unknown-page', 404]]) {
      const response = await fetch(origin + path);
      assert.equal(response.status, status);
      assert.match(response.headers.get('content-type'), /text\/html/);
      assert.match(await response.text(), /id="root"/);
    }
    const password = await fetch(`${base}/auth/password`, { redirect: 'manual' });
    const action = new URL(password.headers.get('location'));
    assert.equal(action.searchParams.get('kc_action'), 'UPDATE_PASSWORD');
    assert.equal(action.searchParams.get('acr_values'), 'mfa');
    assert.equal(action.searchParams.get('code_challenge_method'), 'S256');
    const sessions = await fetch(`${base}/auth/sessions`, { redirect: 'manual' });
    const consoleUrl = new URL(sessions.headers.get('location'));
    assert.equal(consoleUrl.origin, new URL(issuer).origin);
    assert.ok(consoleUrl.pathname.startsWith('/realm/account/'));
  });

  await context.test('emergency selection searches and pages beyond the first fifty records', async () => {
    const account = await api('GET', '/me', person, 200);
    await owner.medicalEntry.createMany({ data: Array.from({ length: 51 }, (_, i) => ({
      patientId: account.patientId, reviewedBy: account.id, kind: 'CONDITION', details: {},
      title: i ? `حالة اختبار ${i}` : 'أقدم بند للطوارئ', createdAt: new Date(Date.now() + i * 1000),
    })) });
    const path = '/me/emergency/entries';
    const page = await api('GET', path, person, 200);
    assert.equal(page.items.length, 50);
    assert.ok(page.next && !page.items.some(({ title }) => title === 'أقدم بند للطوارئ'));
    const older = await api('GET', `${path}?after=${page.next}`, person, 200);
    assert.ok(older.items.some(({ title }) => title === 'أقدم بند للطوارئ'));
    const search = `${path}?${new URLSearchParams({ q: 'أقدم بند' })}`;
    assert.equal((await api('GET', search, person, 200)).items.length, 1);
    assert.deepEqual((await api('GET', search, outsider, 200)).items, []);
    await api('GET', `${path}?after=${page.next}`, outsider, 404);
  });

  await context.test('document processing records the owner choice and external consent once', async (subtest) => {
    const settings = ['OCR_AVAILABLE_PROVIDERS', 'OCR_EXTERNAL_APPROVED'];
    const previous = settings.map((name) => process.env[name]);
    subtest.after(() => settings.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }));
    process.env.OCR_AVAILABLE_PROVIDERS = 'local,openai,claude';
    process.env.OCR_EXTERNAL_APPROVED = 'false';
    const options = '/me/documents/processing-options';
    await api('GET', options, null, 401);
    assert.deepEqual(await api('GET', options, person, 200), { providers: ['manual', 'local'] });

    const image = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#343b52' } }).png().toBuffer();
    async function upload(query, status) {
      const response = await fetch(`${base}/me/documents?kind=PRESCRIPTION&${query}`, { method: 'POST',
        headers: { authorization: `Bearer ${person}`, 'content-type': 'image/png' }, body: image });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    }
    await upload('provider=openai&consent=1', 400);
    process.env.OCR_EXTERNAL_APPROVED = 'true';
    assert.deepEqual(await api('GET', options, person, 200), { providers: ['manual', 'local', 'openai', 'claude'] });
    await upload('provider=claude', 400);
    await upload('provider=local&endpoint=http%3A%2F%2Follama', 400);
    const document = await upload('provider=claude&consent=1', 201);
    assert.equal(document.requestedProvider, 'claude');
    assert.equal(document.status, 'QUEUED');
    assert.equal(document.provider, null);
    const stored = await owner.document.findUniqueOrThrow({ where: { id: document.id } });
    assert.ok(stored.externalConsentAt instanceof Date);
    assert.equal((await upload('provider=claude&consent=1', 201)).id, document.id);
    await upload('provider=local', 409);
    assert.equal((await owner.document.findUniqueOrThrow({ where: { id: document.id } })).externalConsentAt.getTime(), stored.externalConsentAt.getTime());
  });
});
