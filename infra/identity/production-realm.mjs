import { readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const template = new URL('./medical-realm.json', import.meta.url);
const dnsName = /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

function checkImportValue(name, value) {
  // Keycloak resolves placeholders in the file before parsing JSON.
  if (JSON.stringify(value) !== `"${value}"` || value.includes('${')) {
    throw new Error(`${name} contains characters that require manual configuration in Keycloak`);
  }
}

export function productionRealm(env = process.env) {
  const portal = URL.parse(env.WEB_ORIGIN ?? '');
  const host = portal?.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!portal || portal.protocol !== 'https:' || portal.username || portal.password ||
      portal.pathname !== '/' || portal.search || portal.hash ||
      !(dnsName.test(host) || isIP(host)) || /^(?:127\.|0\.0\.0\.0$|::1$|::$)|\.localhost$/i.test(host)) {
    throw new Error('Set WEB_ORIGIN to the deployed HTTPS portal origin');
  }

  const { IDENTITY_SMTP_HOST: smtpHost, IDENTITY_SMTP_FROM: sender, IDENTITY_SMTP_TLS: tls } = env;
  if (!dnsName.test(smtpHost ?? '') || /\.localhost$/i.test(smtpHost) ||
      !/^[^\s<>@]+@[^\s<>@]+$/.test(sender ?? '') || sender.includes('${')) {
    throw new Error('Set IDENTITY_SMTP_HOST and IDENTITY_SMTP_FROM to the SMTP provider hostname and verified sender');
  }
  if (tls !== 'implicit' && tls !== 'starttls') {
    throw new Error('Set IDENTITY_SMTP_TLS to implicit or starttls');
  }
  const port = env.IDENTITY_SMTP_PORT || (tls === 'implicit' ? '465' : '587');
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error('Set IDENTITY_SMTP_PORT to the provider TLS port');
  }
  if (!env.IDENTITY_SMTP_USER?.trim() || !env.IDENTITY_SMTP_PASSWORD?.trim()) {
    throw new Error('Inject IDENTITY_SMTP_USER and IDENTITY_SMTP_PASSWORD from the secret store');
  }
  if ((env.WEB_OIDC_CLIENT_SECRET?.trim().length ?? 0) < 32) {
    throw new Error('Inject a strong WEB_OIDC_CLIENT_SECRET from the secret store');
  }
  for (const name of ['IDENTITY_SMTP_USER', 'IDENTITY_SMTP_PASSWORD', 'WEB_OIDC_CLIENT_SECRET']) {
    checkImportValue(name, env[name]);
  }

  const realm = JSON.parse(readFileSync(template, 'utf8'));
  const webClient = realm.clients.find((client) => client.clientId === 'medical-portal-web');
  realm.sslRequired = 'all';
  realm.smtpServer = {
    host: smtpHost, port, from: sender, fromDisplayName: realm.displayName,
    auth: 'true', authType: 'basic', ssl: String(tls === 'implicit'), starttls: String(tls === 'starttls'),
    user: '${IDENTITY_SMTP_USER}', password: '${IDENTITY_SMTP_PASSWORD}',
  };
  webClient.publicClient = false;
  webClient.clientAuthenticatorType = 'client-secret';
  webClient.secret = '${WEB_OIDC_CLIENT_SECRET}';
  webClient.redirectUris = [`${portal.origin}/v1/auth/callback`];
  const { IDENTITY_GOOGLE_CLIENT_ID: googleClient, IDENTITY_GOOGLE_CLIENT_SECRET: googleSecret } = env;
  if (googleClient || googleSecret) {
    if (!/^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(googleClient ?? '') || !googleSecret?.trim()) {
      throw new Error('Set both IDENTITY_GOOGLE_CLIENT_ID and IDENTITY_GOOGLE_CLIENT_SECRET for Google sign-in');
    }
    checkImportValue('IDENTITY_GOOGLE_CLIENT_SECRET', googleSecret);
    realm.identityProviders = [{
      alias: 'google', providerId: 'google', enabled: true, hideOnLogin: true,
      trustEmail: false, storeToken: false, firstBrokerLoginFlowAlias: 'first broker login',
      config: { clientId: '${IDENTITY_GOOGLE_CLIENT_ID}', clientSecret: '${IDENTITY_GOOGLE_CLIENT_SECRET}',
        defaultScope: 'openid email profile', syncMode: 'IMPORT', prompt: 'select_account' },
    }];
  }
  return realm;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node infra/identity/production-realm.mjs <path>/medical-realm.json');
    const realm = productionRealm();
    writeFileSync(process.argv[2], `${JSON.stringify(realm, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    process.exitCode = 1;
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not create the realm import at the requested path');
  }
}
