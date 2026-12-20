import { Body, ConflictException, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsString, IsUUID, Length } from 'class-validator';
import { Accounts, CurrentIdentity, OidcGuard, type Identity } from './auth.js';
import { Db } from './db.js';
import type { Prisma } from './generated/prisma/client.js';

export const notificationTypes = ['document_approved', 'document_rejected', 'doctor_reply', 'appointment_reminder', 'support_reply'];

class DeviceDto {
  @IsUUID('4') installationId!: string;
  @IsString() @Length(16, 4096) token!: string;
  @IsIn(['android', 'ios', 'web']) platform!: string;
}

class PreferenceDto {
  @IsIn(notificationTypes) type!: string;
  @IsBoolean() enabled!: boolean;
}

const notificationFields = { id: true, type: true, resourceId: true, availableAt: true, readAt: true } as const;

@Controller('me')
@UseGuards(OidcGuard)
export class NotificationsController {
  constructor(private readonly db: Db, private readonly accounts: Accounts) {}

  private async scoped<T>(identity: Identity, run: (tx: Prisma.TransactionClient, userId: string) => Promise<T>) {
    const user = await this.accounts.current(identity);
    return this.db.$transaction(async (tx) => {
      const active = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ${user.id}::uuid AND "disabledAt" IS NULL FOR SHARE`;
      if (!active.length) throw new ForbiddenException();
      await tx.$queryRaw`SELECT set_config('medical.notification_user', ${user.id}, true)`;
      return run(tx, user.id);
    });
  }

  @Post('devices')
  register(@CurrentIdentity() identity: Identity, @Body() input: DeviceDto) {
    return this.scoped(identity, async (tx, userId) => {
      try {
        return await tx.deviceToken.upsert({ where: { installationId: input.installationId },
          create: { userId, ...input }, update: { token: input.token, platform: input.platform, lastSeen: new Date() },
          select: { installationId: true, platform: true, lastSeen: true } });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && ['P2002', 'P2025', 'P2004'].includes(String(error.code))) {
          throw new ConflictException('Device registration must be refreshed on this installation');
        }
        throw error;
      }
    });
  }

  @Delete('devices/:installationId')
  remove(@CurrentIdentity() identity: Identity, @Param('installationId', ParseUUIDPipe) installationId: string) {
    return this.scoped(identity, async (tx, userId) => {
      await tx.deviceToken.deleteMany({ where: { userId, installationId } });
      return { removed: true };
    });
  }

  @Get('notification-preferences')
  preferences(@CurrentIdentity() identity: Identity) {
    return this.scoped(identity, async (tx) => {
      const rows = await tx.notificationPreference.findMany();
      return notificationTypes.map((type) => ({ type, enabled: rows.find((row) => row.type === type)?.enabled ?? true }));
    });
  }

  @Post('notification-preferences')
  preference(@CurrentIdentity() identity: Identity, @Body() input: PreferenceDto) {
    return this.scoped(identity, (tx, userId) => tx.notificationPreference.upsert({ where: { userId_type: { userId, type: input.type } },
      create: { userId, ...input }, update: { enabled: input.enabled }, select: { type: true, enabled: true } }));
  }

  @Get('notifications')
  notifications(@CurrentIdentity() identity: Identity) {
    return this.scoped(identity, (tx) => tx.notification.findMany({ where: { availableAt: { lte: new Date() }, canceledAt: null },
      select: notificationFields, orderBy: [{ availableAt: 'desc' }, { id: 'desc' }], take: 100 }));
  }

  @Get('notifications/:id')
  detail(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string) {
    return this.scoped(identity, async (tx) => {
      const item = await tx.notification.findFirst({ where: { id, availableAt: { lte: new Date() }, canceledAt: null }, select: notificationFields });
      if (!item) throw new NotFoundException();
      return item;
    });
  }

  @Post('notifications/:id/read')
  read(@CurrentIdentity() identity: Identity, @Param('id', ParseUUIDPipe) id: string) {
    return this.scoped(identity, async (tx) => {
      const row = await tx.notification.findFirst({ where: { id, availableAt: { lte: new Date() }, canceledAt: null }, select: notificationFields });
      if (!row) throw new NotFoundException();
      if (row.readAt) return row;
      return tx.notification.update({ where: { id }, data: { readAt: new Date() }, select: notificationFields });
    });
  }
}
