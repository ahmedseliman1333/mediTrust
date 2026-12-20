import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Accounts, CurrentIdentity, OidcGuard, requireMfa, type Identity } from './auth.js';
import { Db } from './db.js';
import type { Prisma, SupportKind, SupportStatus } from './generated/prisma/client.js';

const trim = ({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value;
const accountFields = { id: true, email: true, displayName: true, platformRole: true, disabledAt: true, createdAt: true } as const;
const requestFields = { id: true, kind: true, message: true, status: true, createdAt: true } as const;
const platformActions = ['company.requested', 'company.activated', 'company.settings.updated', 'invitation.created',
  'invitation.revoked', 'invitation.accepted', 'membership.ended', 'platform.account.disabled', 'platform.account.enabled', 'support.status.changed',
  'doctor.enabled', 'doctor.disabled', 'doctor.patient.assigned', 'doctor.patient.revoked'];

class ProfileDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) @Matches(/^[^\p{C}]+$/u) displayName!: string;
}

class AccountFilter {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(120) q?: string;
}

class AccountStateDto {
  @IsBoolean() disabled!: boolean;
}

class SupportDto {
  @IsIn(['HELP', 'CORRECTION', 'DELETION']) kind!: SupportKind;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(1000) message!: string;
}

class SupportStateDto {
  @IsIn(['OPEN', 'IN_PROGRESS', 'RESOLVED']) status!: SupportStatus;
}

class SupportMessageDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(2000) message!: string;
}

@Controller()
@UseGuards(OidcGuard)
export class AccountController {
  constructor(private readonly db: Db, private readonly accounts: Accounts) {}

  private async operator(identity: Identity, recent = false) {
    const actor = await this.accounts.current(identity);
    if (actor.platformRole !== 'OPERATOR') throw new ForbiddenException();
    requireMfa(identity, recent);
    return actor;
  }

  private supportScope<T>(key: string, value: string, run: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config(${key}, ${value}, true)`;
      return run(tx);
    });
  }

  @Post('me/account')
  async profile(@CurrentIdentity() identity: Identity, @Body() input: ProfileDto) {
    const user = await this.accounts.current(identity);
    return this.db.user.update({ where: { id: user.id }, data: input, select: { displayName: true } });
  }

  @Get('me/support')
  async requests(@CurrentIdentity() identity: Identity) {
    const user = await this.accounts.current(identity);
    return this.supportScope('medical.support_user_id', user.id, (tx) => tx.supportRequest.findMany({
      where: { userId: user.id }, select: requestFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
    }));
  }

  @Post('me/support')
  async create(@CurrentIdentity() identity: Identity, @Body() input: SupportDto) {
    const user = await this.accounts.current(identity);
    return this.supportScope('medical.support_user_id', user.id, (tx) => tx.supportRequest.create({
      data: { userId: user.id, kind: input.kind, message: input.message }, select: requestFields,
    }));
  }

  @Get('operations/accounts')
  async list(@CurrentIdentity() identity: Identity, @Query() query: AccountFilter) {
    await this.operator(identity);
    const literal = query.q?.replace(/[\\%_]/g, '\\$&');
    const search = literal ? { contains: literal, mode: 'insensitive' as const } : undefined;
    return this.db.user.findMany({ where: search ? { OR: [{ email: search }, { displayName: search }] } : {},
      select: accountFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  }

  @Post('operations/accounts/:id/state')
  async state(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() input: AccountStateDto) {
    const actor = await this.operator(identity, true);
    return this.db.$transaction(async (tx) => {
      const now = new Date();
      const changed = await tx.user.updateMany({ where: { id, platformRole: 'USER', disabledAt: input.disabled ? null : { not: null } },
        data: { disabledAt: input.disabled ? now : null, ...(input.disabled ? { sessionsValidAfter: now } : {}) } });
      const account = await tx.user.findFirst({ where: { id, platformRole: 'USER' }, select: accountFields });
      if (!account) throw new NotFoundException();
      if (changed.count) await tx.auditEvent.create({ data: { actorId: actor.id, resourceId: id,
        action: input.disabled ? 'platform.account.disabled' : 'platform.account.enabled' } });
      return account;
    });
  }

  @Get('operations/support')
  async queue(@CurrentIdentity() identity: Identity) {
    await this.operator(identity);
    return this.supportScope('medical.support_operator', 'yes', (tx) => tx.supportRequest.findMany({
      select: { ...requestFields, user: { select: { email: true } } },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }], take: 100,
    }));
  }

  @Get('me/support/:id/messages')
  async supportMessages(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string) {
    const user = await this.accounts.current(identity);
    return this.supportScope('medical.support_user_id', user.id, async (tx) => {
      const request = await tx.supportRequest.findFirst({ where: { id, userId: user.id }, select: { id: true } });
      if (!request) throw new NotFoundException();
      return tx.supportMessage.findMany({ where: { requestId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 });
    });
  }

  @Get('operations/support/:id/messages')
  async operatorSupportMessages(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string) {
    await this.operator(identity);
    return this.supportScope('medical.support_operator', 'yes', async (tx) => {
      const request = await tx.supportRequest.findUnique({ where: { id }, select: { id: true } });
      if (!request) throw new NotFoundException();
      return tx.supportMessage.findMany({ where: { requestId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100 });
    });
  }

  @Post('operations/support/:id/messages')
  async reply(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() input: SupportMessageDto) {
    const actor = await this.operator(identity, true);
    return this.supportScope('medical.support_operator', 'yes', async (tx) => {
      const request = await tx.supportRequest.findUnique({ where: { id }, select: { id: true } });
      if (!request) throw new NotFoundException();
      const message = await tx.supportMessage.create({ data: { requestId: id, authorId: actor.id, message: input.message } });
      await tx.auditEvent.create({ data: { actorId: actor.id, resourceId: message.id, action: 'support.message.created' } });
      return message;
    });
  }

  @Post('operations/support/:id/state')
  async handle(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string, @Body() input: SupportStateDto) {
    const actor = await this.operator(identity, true);
    return this.supportScope('medical.support_operator', 'yes', async (tx) => {
      const changed = await tx.supportRequest.updateMany({ where: { id, status: { not: input.status } }, data: { status: input.status } });
      const request = await tx.supportRequest.findUnique({ where: { id }, select: requestFields });
      if (!request) throw new NotFoundException();
      if (changed.count) await tx.auditEvent.create({ data: { actorId: actor.id, resourceId: id, action: 'support.status.changed' } });
      return request;
    });
  }

  @Get('operations/activity')
  async activity(@CurrentIdentity() identity: Identity) {
    await this.operator(identity);
    return this.db.auditEvent.findMany({ where: { action: { in: platformActions } },
      select: { id: true, action: true, actorId: true, resourceId: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  }
}
