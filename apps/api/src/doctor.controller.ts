import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { Accounts, CurrentIdentity, OidcGuard, requireMfa, type Identity } from './auth.js';
import { Db } from './db.js';
import type { Prisma } from './generated/prisma/client.js';

class DoctorStateDto {
  @IsBoolean() enabled!: boolean;
}

class AssignmentStateDto {
  @IsBoolean() active!: boolean;
}

const assignmentFields = { doctorId: true, patientId: true, assignedAt: true, revokedAt: true } as const;

@Controller()
@UseGuards(OidcGuard)
export class DoctorController {
  constructor(private readonly db: Db, private readonly accounts: Accounts) {}

  private async operator<T>(identity: Identity, run: (tx: Prisma.TransactionClient, actorId: string) => Promise<T>) {
    const actor = await this.accounts.current(identity);
    if (actor.platformRole !== 'OPERATOR') throw new ForbiddenException();
    requireMfa(identity, true);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('medical.doctor_operator', 'yes', true)`;
      return run(tx, actor.id);
    });
  }

  @Post('operations/doctors/:doctorId/state')
  state(@CurrentIdentity() identity: Identity, @Param('doctorId', ParseUUIDPipe) doctorId: string, @Body() input: DoctorStateDto) {
    return this.operator(identity, async (tx, actorId) => {
      const account = await tx.user.findFirst({ where: { id: doctorId, platformRole: 'USER', ...(input.enabled ? { disabledAt: null } : {}) }, select: { id: true } });
      if (!account) throw new NotFoundException();
      const doctor = await tx.doctorProfile.upsert({ where: { userId: doctorId },
        create: { userId: doctorId, enabled: input.enabled }, update: { enabled: input.enabled } });
      if (!input.enabled) await tx.doctorAssignment.updateMany({ where: { doctorId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.auditEvent.create({ data: { actorId, resourceId: doctorId, action: input.enabled ? 'doctor.enabled' : 'doctor.disabled' } });
      return doctor;
    });
  }

  @Post('operations/doctors/:doctorId/patients/:patientId/state')
  assignment(@CurrentIdentity() identity: Identity, @Param('doctorId', ParseUUIDPipe) doctorId: string,
    @Param('patientId', ParseUUIDPipe) patientId: string, @Body() input: AssignmentStateDto) {
    return this.operator(identity, async (tx, actorId) => {
      const locked = await tx.$queryRaw<{ userId: string }[]>`SELECT "userId" FROM "DoctorProfile" WHERE "userId" = ${doctorId}::uuid FOR UPDATE`;
      if (!locked.length) throw new NotFoundException();
      const doctor = await tx.doctorProfile.findFirst({ where: { userId: doctorId, ...(input.active ? { enabled: true, user: { disabledAt: null } } : {}) } });
      const patient = await tx.patientProfile.findFirst({ where: { id: patientId, userId: { not: doctorId }, ...(input.active ? { user: { disabledAt: null } } : {}) }, select: { id: true } });
      if (!doctor || !patient) throw new NotFoundException();
      const key = { doctorId, patientId };
      const existing = await tx.doctorAssignment.findUnique({ where: { doctorId_patientId: key }, select: assignmentFields });
      if (!input.active && !existing) throw new NotFoundException();
      if (existing && (existing.revokedAt === null) === input.active) return existing;
      const now = new Date();
      const assignment = await tx.doctorAssignment.upsert({ where: { doctorId_patientId: key },
        create: { ...key, assignedAt: now }, update: input.active ? { assignedAt: now, revokedAt: null } : { revokedAt: now }, select: assignmentFields });
      await tx.auditEvent.create({ data: { actorId, resourceId: patientId, action: input.active ? 'doctor.patient.assigned' : 'doctor.patient.revoked' } });
      return assignment;
    });
  }

  @Get('doctor/patients')
  async patients(@CurrentIdentity() identity: Identity) {
    const actor = await this.accounts.current(identity);
    requireMfa(identity);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('medical.doctor_user_id', ${actor.id}, true)`;
      const doctor = await tx.doctorProfile.findFirst({ where: { userId: actor.id, enabled: true, user: { disabledAt: null } }, select: { userId: true } });
      if (!doctor) throw new ForbiddenException();
      return tx.doctorAssignment.findMany({ where: { doctorId: actor.id, revokedAt: null, patient: { user: { disabledAt: null } } },
        select: assignmentFields, orderBy: [{ assignedAt: 'desc' }, { patientId: 'asc' }], take: 100 });
    });
  }
}
