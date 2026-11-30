import assert from 'node:assert/strict';
import test from 'node:test';
import { productionRealm } from '../../../infra/identity/production-realm.mjs';

const settings = {
  WEB_ORIGIN: 'https://portal.example.test/',
  WEB_OIDC_CLIENT_SECRET: 'example-for-contract-tests-only-123',
  IDENTITY_SMTP_HOST: 'smtp.example.test',
  IDENTITY_SMTP_FROM: 'accounts@example.test',
  IDENTITY_SMTP_TLS: 'implicit',
  IDENTITY_SMTP_USER: 'fixture-user',
  IDENTITY_SMTP_PASSWORD: 'fixture-password',
};

test('production realm retains web and mobile login contracts and uses HTTPS', () => {
  const realm = productionRealm(settings);
  assert.equal(realm.sslRequired, 'all');
  assert.equal(realm.verifyEmail, true);
  assert.equal(realm.resetPasswordAllowed, true);
  assert.equal(realm.bruteForceProtected, true);
  assert.equal(JSON.parse(realm.attributes['acr.loa.map'])['medical-mfa'], 2);
  assert.ok(realm.authenticationFlows.some(({ alias, authenticationExecutions }) => alias === 'Medical OTP' &&
    authenticationExecutions.some(({ authenticator, requirement }) => authenticator === 'auth-otp-form' && requirement === 'REQUIRED')));

  const [web, mobile] = realm.clients;
  assert.equal(web.clientId, 'medical-portal-web');
  assert.equal(web.publicClient, false);
  assert.equal(web.clientAuthenticatorType, 'client-secret');
  assert.equal(web.secret, '${WEB_OIDC_CLIENT_SECRET}');
  assert.deepEqual(web.redirectUris, ['https://portal.example.test/v1/auth/callback']);
  assert.equal(mobile.clientId, 'medical-portal-mobile');
  assert.equal(mobile.publicClient, true);
  assert.equal(mobile.secret, undefined);
  assert.deepEqual(mobile.redirectUris, ['com.medicalportal.mobile:/oauth2redirect']);
  for (const client of realm.clients) {
    assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
    assert.equal(client.standardFlowEnabled, true);
    assert.equal(client.implicitFlowEnabled, false);
    assert.equal(client.directAccessGrantsEnabled, false);
    assert.equal(client.protocolMappers[0].config['included.custom.audience'], 'medical-portal-api');
  }
  assert.ok(!JSON.stringify(realm).includes(settings.WEB_OIDC_CLIENT_SECRET));
});

test('production realm requires authenticated TLS SMTP and keeps credentials out of export', () => {
  const { smtpServer } = productionRealm(settings);
  assert.deepEqual(smtpServer, {
    host: 'smtp.example.test', port: '465', from: 'accounts@example.test', fromDisplayName: 'ملفي',
    auth: 'true', authType: 'basic', ssl: 'true', starttls: 'false',
    user: '${IDENTITY_SMTP_USER}', password: '${IDENTITY_SMTP_PASSWORD}',
  });
  const starttls = productionRealm({ ...settings, IDENTITY_SMTP_TLS: 'starttls' }).smtpServer;
  assert.equal(starttls.port, '587');
  assert.equal(starttls.ssl, 'false');
  assert.equal(starttls.starttls, 'true');
  assert.throws(() => productionRealm({ ...settings, IDENTITY_SMTP_HOST: undefined }), /SMTP_HOST/);
  assert.throws(() => productionRealm({ ...settings, IDENTITY_SMTP_PASSWORD: undefined }), /SMTP_PASSWORD/);
  assert.throws(() => productionRealm({ ...settings, IDENTITY_SMTP_PASSWORD: 'fixture"password' }), /SMTP_PASSWORD/);
  assert.throws(() => productionRealm({ ...settings, IDENTITY_SMTP_USER: '${nested}' }), /SMTP_USER/);
  assert.throws(() => productionRealm({ ...settings, IDENTITY_SMTP_TLS: 'plain' }), /SMTP_TLS/);
  assert.throws(() => productionRealm({ ...settings, WEB_OIDC_CLIENT_SECRET: '' }), /CLIENT_SECRET/);
});

test('production realm rejects a local or non-origin portal URL', () => {
  for (const WEB_ORIGIN of ['http://portal.example.test', 'https://127.0.0.1', 'https://[::1]',
    'https://portal.example.test/path', 'https://portal.example.test/?x=1', 'https://*.example.test']) {
    assert.throws(() => productionRealm({ ...settings, WEB_ORIGIN }), /WEB_ORIGIN/);
  }
});

test('SendGrid settings enforce authenticated STARTTLS and keep the key out of the realm file', () => {
  const sendgrid = { ...settings, IDENTITY_SMTP_PROVIDER: 'sendgrid', IDENTITY_SMTP_PASSWORD: 'SG.fixture.not-a-live-credential',
    IDENTITY_SMTP_HOST: 'ignored.example.test', IDENTITY_SMTP_PORT: '25', IDENTITY_SMTP_USER: undefined };
  const { smtpServer } = productionRealm(sendgrid);
  assert.deepEqual(smtpServer, {
    host: 'smtp.sendgrid.net', port: '587', from: settings.IDENTITY_SMTP_FROM, fromDisplayName: 'ملفي',
    auth: 'true', authType: 'basic', ssl: 'false', starttls: 'true',
    user: 'apikey', password: '${IDENTITY_SMTP_PASSWORD}',
  });
  assert.ok(!JSON.stringify(smtpServer).includes(sendgrid.IDENTITY_SMTP_PASSWORD));
  assert.throws(() => productionRealm({ ...sendgrid, IDENTITY_SMTP_PASSWORD: 'fixture\nkey' }), /SendGrid API key/);
});

test('Resend uses implicit TLS without including the mail key in the realm export', () => {
  const resend = { ...settings, IDENTITY_SMTP_PROVIDER: 'resend', IDENTITY_SMTP_PASSWORD: 're_fixture',
    IDENTITY_SMTP_USER: undefined, IDENTITY_SMTP_TLS: 'plain', IDENTITY_SMTP_PORT: '25' };
  const { smtpServer } = productionRealm(resend);
  assert.deepEqual(smtpServer, {
    host: 'smtp.resend.com', port: '465', from: settings.IDENTITY_SMTP_FROM, fromDisplayName: 'ملفي',
    auth: 'true', authType: 'basic', ssl: 'true', starttls: 'false',
    user: 'resend', password: '${IDENTITY_SMTP_PASSWORD}',
  });
  assert.ok(!JSON.stringify(smtpServer).includes(resend.IDENTITY_SMTP_PASSWORD));
});

test('Google sign-in is opt-in and exported with credentials in the secret store', () => {
  assert.ok(!productionRealm(settings).identityProviders?.length);
  const google = {
    IDENTITY_GOOGLE_CLIENT_ID: '123-fixture.apps.googleusercontent.com',
    IDENTITY_GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  };
  const realm = productionRealm({ ...settings, ...google });
  const [provider] = realm.identityProviders;
  assert.equal(provider.providerId, 'google');
  assert.equal(provider.hideOnLogin, true);
  assert.equal(provider.storeToken, false);
  assert.equal(provider.trustEmail, false);
  assert.equal(provider.firstBrokerLoginFlowAlias, 'first broker login');
  assert.equal(provider.config.clientId, '${IDENTITY_GOOGLE_CLIENT_ID}');
  assert.equal(provider.config.clientSecret, '${IDENTITY_GOOGLE_CLIENT_SECRET}');
  assert.ok(!JSON.stringify(realm).includes(google.IDENTITY_GOOGLE_CLIENT_SECRET));
  assert.throws(() => productionRealm({ ...settings, IDENTITY_GOOGLE_CLIENT_ID: google.IDENTITY_GOOGLE_CLIENT_ID }), /GOOGLE_CLIENT_SECRET/);
});

test('managed accounts can use Keycloak without SMTP and retain verified email', () => {
  const env = {
    WEB_ORIGIN: settings.WEB_ORIGIN,
    WEB_OIDC_CLIENT_SECRET: settings.WEB_OIDC_CLIENT_SECRET,
    IDENTITY_SMTP_PROVIDER: 'disabled',
  };
  const realm = productionRealm(env);
  assert.equal(realm.registrationAllowed, false);
  assert.equal(realm.resetPasswordAllowed, false);
  assert.equal(realm.verifyEmail, true);
  assert.equal(realm.smtpServer, undefined);
  assert.equal(realm.identityProviders?.length ?? 0, 0);
  assert.throws(() => productionRealm({ ...env, IDENTITY_GOOGLE_CLIENT_ID: '123-fixture.apps.googleusercontent.com',
    IDENTITY_GOOGLE_CLIENT_SECRET: 'fixture-google-secret' }), /requires an identity SMTP provider/);
});
