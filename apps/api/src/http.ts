import { Catch, HttpException, ValidationPipe, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.js';
import { maxImageBytes } from './storage.js';
import { csrfAllowed, type WebRequest } from './web-auth.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

@Catch()
class HttpErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    if (error instanceof HttpException) {
      const body = error.getResponse();
      const status = error.getStatus();
      return response.status(status).json(typeof body === 'string' ? { statusCode: status, message: body } : body);
    }
    const code = error && typeof error === 'object' && 'status' in error && error.status;
    if (code === 400 || code === 413 || code === 415) {
      return response.status(code).json({ statusCode: code, message: 'Invalid request body' });
    }
    console.error('Unexpected API failure', error instanceof Error ? error.name : 'UnknownError');
    return response.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}

export async function createApp(quiet = false) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: quiet ? false : ['log', 'warn', 'error'], bodyParser: false, abortOnError: false,
  });
  if (process.env.TRUST_PROXY_HOPS === '1') app.set('trust proxy', 1);
  app.use(helmet());
  app.use((_request: unknown, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use((request: WebRequest, response: { status(code: number): { json(body: object): void } }, next: () => void) => {
    if (!csrfAllowed(request)) return response.status(403).json({ statusCode: 403, message: 'Request origin is not allowed' });
    next();
  });
  const webRoot = resolve('apps/web/dist');
  if (existsSync(resolve(webRoot, 'index.html'))) {
    app.useStaticAssets(webRoot);
    app.use((request: { method: string; path: string }, response: { status(code: number): void; sendFile(path: string): void; setHeader(name: string, value: string): void }, next: () => void) => {
      if (!['GET', 'HEAD'].includes(request.method) || /^\/(?:v1|assets)(?:\/|$)/.test(request.path)) return next();
      const path = request.path.replace(/\/$/, '') || '/';
      if (!['/', '/login', '/e', '/privacy', '/support'].includes(path)) response.status(404);
      if (path === '/e' || path === '/login') response.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
      response.sendFile(resolve(webRoot, 'index.html'));
    });
  }
  let lookupWindow = Date.now();
  const lookupRequests = new Map<string, number>();
  app.use('/v1/emergency/lookup', (request: { ip?: string }, response: { status(code: number): { json(body: object): void } }, next: () => void) => {
    if (Date.now() - lookupWindow >= 60_000) { lookupRequests.clear(); lookupWindow = Date.now(); }
    const address = request.ip ?? 'local';
    const count = lookupRequests.get(address) ?? 0;
    if (count >= 45 || (!count && lookupRequests.size >= 10_000)) {
      return response.status(429).json({ statusCode: 429, message: 'Too many requests' });
    }
    lookupRequests.set(address, count + 1);
    next();
  });
  app.useBodyParser('json', { limit: '16kb' });
  app.useBodyParser('raw', { type: ['image/jpeg', 'image/png'], limit: maxImageBytes });
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new HttpErrors());
  app.useGlobalPipes(new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    validationError: { target: false, value: false },
  }));
  return app;
}
