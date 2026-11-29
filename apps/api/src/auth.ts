import {
  createParamDecorator, ForbiddenException, Injectable, UnauthorizedException,
  type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Db, required } from './db.js';
import type { User } from './generated/prisma/client.js';
import { webAccessToken, type WebRequest } from './web-auth.js';

export interface Identity {
  subject: string;
  email: string;
  name: string | null;
  mfa: boolean;
  authTime: number | undefined;
  issuedAt: number;
}

interface AuthenticatedRequest extends WebRequest {
  identity: Identity;
}

@Injectable()
export class OidcGuard implements CanActivate {
  private readonly issuer = required('OIDC_ISSUER');
  private readonly audience = required('OIDC_AUDIENCE');
  private readonly jwks = createRemoteJWKSet(new URL(required('OIDC_JWKS_URL')), { timeoutDuration: 4000 });
  private readonly mfaAcr = required('OIDC_MFA_ACR');

  constructor() {
    if (process.env.NODE_ENV === 'production') {
      for (const url of [this.issuer, required('OIDC_JWKS_URL')]) {
        if (new URL(url).protocol !== 'https:') throw new Error('Production OIDC requires HTTPS');
      }
    }
  }

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    const token = header ? /^Bearer ([\w.-]+)$/i.exec(header)?.[1] : webAccessToken(request);
    if (!token) throw new UnauthorizedException();

    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat', 'sub'],
        maxTokenAge: '10 minutes',
        clockTolerance: 5,
      });
      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const { iat, auth_time: authTime } = payload;
      if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0 ||
          (authTime !== undefined && (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime <= 0 || authTime > iat + 5)) ||
          typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255 || payload.email_verified !== true ||
          !email || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
        throw new Error('Invalid identity');
      }
      request.identity = {
        subject: payload.sub,
        email,
        name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 160) || null : null,
        mfa: payload.acr === this.mfaAcr,
        authTime,
        issuedAt: iat,
      };
      return true;
    } catch {
      throw new UnauthorizedException('A valid access token with a verified email is required');
    }
  }
}

export const CurrentIdentity = createParamDecorator(
  (_: unknown, context: ExecutionContext): Identity =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().identity,
);

export function requireMfa(identity: Identity, recent = false) {
  const now = Math.floor(Date.now() / 1000);
  const { authTime } = identity;
  if (!identity.mfa || (recent && (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime > now + 5 || now - authTime > 300))) {
    throw new ForbiddenException(recent ? 'Recent MFA required' : 'MFA required');
  }
}

@Injectable()
export class Accounts {
  constructor(private readonly db: Db) {}

  async current(identity: Identity): Promise<User> {
    const user = await this.db.user.findUnique({ where: { subject: identity.subject } });
    if (!user || user.email !== identity.email) throw new ForbiddenException();
    this.requireActive(user, identity);
    return user;
  }

  requireActive(user: User, identity: Identity) {
    if (user.disabledAt || (user.sessionsValidAfter && (identity.authTime ?? identity.issuedAt) * 1000 <= user.sessionsValidAfter.getTime())) {
      throw new ForbiddenException();
    }
  }
}
