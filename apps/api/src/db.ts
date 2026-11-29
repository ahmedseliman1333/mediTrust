import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}

export function databaseConnectionString(name: 'DATABASE_URL' | 'WORKER_DATABASE_URL'): string {
  const connectionString = required(name);
  if (process.env.NODE_ENV !== 'production') return connectionString;

  const url = URL.parse(connectionString);
  const modes = url?.searchParams.getAll('sslmode');
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      url.hostname.includes('%') || url.searchParams.has('host') ||
      modes?.length !== 1 || modes[0] !== 'verify-full' || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error(`${name} requires PostgreSQL with sslmode=verify-full in production`);
  }
  return connectionString;
}

@Injectable()
export class Db extends PrismaClient implements OnModuleDestroy {
  constructor() {
    super({ adapter: new PrismaPg({
      connectionString: databaseConnectionString('DATABASE_URL'),
      connectionTimeoutMillis: 5000,
    }) });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
