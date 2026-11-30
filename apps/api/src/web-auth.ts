import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Controller, Get, Post, Req, Res, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { required } from './db.js';

export type WebRequest = {
  headers: { accept?: string; cookie?: string; origin?: string; authorization?: string; 'x-portal-request'?: string };
  query: Record<string, unknown>;
  method: string;
};
type WebResponse = { setHeader(name: string, value: string | string[]): void; redirect(url: string): void };
const session = 'medical_session';
const transaction = 'medical_login';
const loginLifetime = 300;
const registrationLifetime = 900;
type AuthIntent = 'login' | 'register' | 'google' | 'recover' | 'password';

function key() {
  const value = process.env.WEB_SESSION_KEY;
  if (!value || !/^[a-f\d]{64}$/i.test(value)) throw new ServiceUnavailableException('Web sign-in is not configured');
  return Buffer.from(value, 'hex');
}

function seal(value: string, purpose: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(Buffer.from(purpose));
  return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function open(value: string, purpose: string) {
  const data = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
}

function webOrigin() {
  const url = new URL(required('WEB_ORIGIN'));
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || process.env.NODE_ENV === 'production')) {
    throw new Error('WEB_ORIGIN must use HTTPS in production or HTTP in development');
  }
  return url.origin;
}

function cookies(request: WebRequest, name: string) {
  if (!request.headers.cookie) return [];
  const prefix = `${webOrigin().startsWith('https:') ? '__Host-' : ''}${name}=`;
  return request.headers.cookie.split(';').map((item) => item.trim()).filter((item) => item.startsWith(prefix))
    .map((item) => item.slice(prefix.length));
}

function cookie(request: WebRequest, name: string) {
  const values = cookies(request, name);
  return values.length === 1 ? values[0] : undefined;
}

function cookieHeader(name: string, value: string, age: number) {
  const secure = webOrigin().startsWith('https:');
  return `${secure ? '__Host-' : ''}${name}=${value}; Path=${secure ? '/' : '/v1'}; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function csrfAllowed(req: WebRequest) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
      (!cookies(req, session).length && !cookies(req, transaction).length)) return true;
  return req.headers.origin === webOrigin() && req.headers['x-portal-request'] === '1';
}

export function webAccessToken(req: WebRequest) {
  const value = cookie(req, session);
  if (!value) return undefined;
  try { return open(value, session); } catch { return undefined; }
}

async function metadata() {
  const issuer = required('OIDC_ISSUER');
  const origin = process.env.NODE_ENV === 'development' ? process.env.OIDC_DISCOVERY_ISSUER || issuer : issuer;
  const result = await fetch(`${origin.replace(/\/$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!result.ok) throw new ServiceUnavailableException('Identity provider unavailable');
  const data = await result.json() as { issuer?: unknown; authorization_endpoint?: unknown; token_endpoint?: unknown;
    authorization_response_iss_parameter_supported?: unknown };
  if (data.issuer !== issuer || typeof data.authorization_endpoint !== 'string' || typeof data.token_endpoint !== 'string') {
    throw new ServiceUnavailableException('Invalid identity provider');
  }
  for (const endpoint of [data.authorization_endpoint, data.token_endpoint]) {
    const url = new URL(endpoint);
    if (url.username || url.password || url.hash ||
        (url.protocol !== 'https:' && (url.protocol !== 'http:' || process.env.NODE_ENV === 'production'))) {
      throw new ServiceUnavailableException('Invalid identity endpoint');
    }
  }
  return { authorization: data.authorization_endpoint, token: data.token_endpoint,
    requireIssuer: data.authorization_response_iss_parameter_supported === true };
}

function acceptsSignInPage(request: WebRequest) {
  return request.headers.accept?.split(',').some((type) => type.split(';')[0].trim() === 'text/html');
}

@Controller('auth')
export class BrowserAuth {
  @Get('options')
  options() {
    const selfService = process.env.IDENTITY_SMTP_PROVIDER !== 'disabled';
    return { google: selfService && process.env.WEB_OIDC_GOOGLE_ENABLED === 'true', selfService };
  }

  @Get('login')
  login(@Req() request: WebRequest, @Res() response: WebResponse) {
    return this.begin(request, response, 'login');
  }

  @Get('register')
  register(@Req() request: WebRequest, @Res() response: WebResponse) {
    return this.begin(request, response, 'register');
  }

  @Get('recover')
  recover(@Req() request: WebRequest, @Res() response: WebResponse) {
    return this.begin(request, response, 'recover');
  }

  @Get('google')
  google(@Req() request: WebRequest, @Res() response: WebResponse) {
    return this.begin(request, response, 'google');
  }

  @Get('password')
  password(@Req() request: WebRequest, @Res() response: WebResponse) {
    return this.begin(request, response, 'password');
  }

  @Get('sessions')
  async sessions(@Res() response: WebResponse) {
    try {
      const url = new URL((await metadata()).authorization);
      const suffix = '/protocol/openid-connect/auth';
      if (!url.pathname.endsWith(suffix)) throw new Error('Unsupported account console');
      url.pathname = url.pathname.slice(0, -suffix.length) + '/account/account-security/device-activity';
      url.search = '';
      url.hash = '';
      return response.redirect(url.href);
    } catch {
      return response.redirect('/login?error=unavailable');
    }
  }

  private async begin(request: WebRequest, response: WebResponse, intent: AuthIntent) {
    const mode = request.query.mode;
    const workspace = (intent === 'login' || intent === 'password') && (mode === 'company' || mode === 'operations') ? mode : 'individual';
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    let url: URL;
    try {
      const options = this.options();
      if (intent === 'google' && !options.google) throw new Error('Google sign-in is disabled');
      if ((intent === 'register' || intent === 'recover') && !options.selfService) {
        if (acceptsSignInPage(request)) return response.redirect('/login?error=managed');
        throw new Error('Self-service accounts are disabled');
      }
      url = new URL((await metadata()).authorization);
      if (intent === 'recover') {
        if (!url.pathname.endsWith('/protocol/openid-connect/auth')) throw new Error('Unsupported recovery endpoint');
        url.pathname = url.pathname.replace(/\/auth$/, '/forgot-credentials');
      }
    } catch {
      if (acceptsSignInPage(request)) return response.redirect(`/login?mode=${workspace}&error=unavailable`);
      throw new ServiceUnavailableException('Identity provider unavailable');
    }
    for (const [name, value] of Object.entries({ response_type: 'code', client_id: required('WEB_OIDC_CLIENT_ID'),
      redirect_uri: `${webOrigin()}/v1/auth/callback`, scope: 'openid email profile', prompt: intent === 'register' ? 'create' : 'login', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })) url.searchParams.set(name, value);
    if (intent === 'google') url.searchParams.set('kc_idp_hint', 'google');
    if (intent === 'password') url.searchParams.set('kc_action', 'UPDATE_PASSWORD');
    const stepUp = intent === 'password' || (intent === 'login' && request.query.stepup === '1');
    if (workspace !== 'individual' || stepUp) {
      url.searchParams.set('acr_values', required('OIDC_MFA_ACR'));
      url.searchParams.set('max_age', '0');
    }
    const timeline = workspace === 'individual' && stepUp && request.query.page === 'timeline';
    const page = intent === 'password' ? 'account' : request.query.page === 'support' ? 'support'
      : request.query.page === 'account' ? 'account' : timeline ? 'timeline' : undefined;
    const lifetime = intent === 'register' || intent === 'recover' ? registrationLifetime : loginLifetime;
    const expiresAt = Date.now() + lifetime * 1000;
    response.setHeader('Set-Cookie', cookieHeader(transaction, seal(JSON.stringify({ state, verifier, workspace, page, timeline, expiresAt }), transaction), lifetime));
    response.redirect(url.href);
  }

  @Get('callback')
  async callback(@Req() request: WebRequest, @Res() response: WebResponse) {
    response.setHeader('Set-Cookie', cookieHeader(transaction, '', 0));
    try {
      const { state, verifier, workspace, page, timeline, expiresAt } = JSON.parse(open(cookie(request, transaction) ?? '', transaction));
      const { code, state: returnedState, iss } = request.query;
      if (typeof expiresAt !== 'number' || Date.now() >= expiresAt || state !== returnedState || typeof code !== 'string' ||
          (iss !== undefined && iss !== required('OIDC_ISSUER')) || !['individual', 'company', 'operations'].includes(workspace)) throw new Error();
      const body = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier,
        client_id: required('WEB_OIDC_CLIENT_ID'), redirect_uri: `${webOrigin()}/v1/auth/callback` });
      if (process.env.WEB_OIDC_CLIENT_SECRET) body.set('client_secret', process.env.WEB_OIDC_CLIENT_SECRET);
      const provider = await metadata();
      if (provider.requireIssuer && iss !== required('OIDC_ISSUER')) throw new Error();
      const exchange = await fetch(provider.token, { method: 'POST', body, signal: AbortSignal.timeout(7000), redirect: 'error' });
      if (!exchange.ok) throw new Error();
      const result = await exchange.json() as { access_token?: unknown; token_type?: string; expires_in?: number };
      if (result.token_type?.toLowerCase() !== 'bearer' || typeof result.access_token !== 'string' || result.access_token.length > 2700) throw new Error();
      const expires = typeof result.expires_in === 'number' && result.expires_in > 0 ? Math.min(600, Math.floor(result.expires_in)) : 300;
      response.setHeader('Set-Cookie', [cookieHeader(transaction, '', 0), cookieHeader(session, seal(result.access_token, session), expires)]);
      const next = ['account', 'support', 'timeline'].includes(page) ? page : timeline === true ? 'timeline' : '';
      response.redirect(`/?workspace=${workspace}${next ? `&page=${next}` : ''}`);
    } catch {
      if (acceptsSignInPage(request)) return response.redirect('/login?error=callback');
      throw new UnauthorizedException('Sign-in could not be completed. Start a new sign-in.');
    }
  }

  @Post('logout')
  logout(@Res({ passthrough: true }) response: WebResponse) {
    response.setHeader('Set-Cookie', [cookieHeader(session, '', 0), cookieHeader(transaction, '', 0)]);
    return { signedOut: true };
  }
}
