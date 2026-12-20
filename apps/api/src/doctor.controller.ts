import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Post, StreamableFile, UseGuards } from '@nestjs/common';
import { IsBoolean, IsString, Length } from 'class-validator';
import { Transform } from 'class-transformer';
import { Accounts, CurrentIdentity, OidcGuard, requireMfa, type Identity } from './auth.js';
import { Db } from './db.js';
import type { Prisma } from './generated/prisma/client.js';
import { PatientData, patientAudit } from './patient-data.js';
import { ApprovalDto, VersionDto } from './medical.controller.js';

class DoctorStateDto {
  @IsBoolean() enabled!: boolean;
}

class AssignmentStateDto {
  @IsBoolean() active!: boolean;
}

class DoctorMessageDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Length(1, 2000) message!: string;
}

async function lockDoctor(tx: Prisma.TransactionClient, doctorId: string) {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${'doctor:' + doctorId}, 0))) AS lock`;
}

const assignmentFields = { doctorId: true, patientId: true, assignedAt: true, revokedAt: true } as const;

@Controller()
@UseGuards(OidcGuard)
export class DoctorController {
  constructor(private readonly db: Db, private readonly accounts: Accounts, private readonly medical: PatientData) {}

  private async assigned<T>(identity: Identity, patientId: string, run: (tx: Prisma.TransactionClient, doctorId: string) => Promise<T>) {
    const actor = await this.accounts.current(identity);
    requireMfa(identity, true);
    return this.db.$transaction(async (tx) => {
      await lockDoctor(tx, actor.id);
      await tx.$queryRaw`SELECT set_config('medical.doctor_user_id', ${actor.id}, true)`;
      const assignment = await tx.doctorAssignment.findFirst({ where: { doctorId: actor.id, patientId, revokedAt: null,
        doctor: { enabled: true, user: { disabledAt: null } }, patient: { user: { disabledAt: null } } }, select: { patientId: true } });
      if (!assignment) throw new NotFoundException();
      await tx.$queryRaw`SELECT set_config('medical.patient_id', ${patientId}, true)`;
      return run(tx, actor.id);
    });
  }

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
      await lockDoctor(tx, doctorId);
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
      await lockDoctor(tx, doctorId);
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

  @Get('doctor/patients/:patientId/documents')
  documents(@CurrentIdentity() identity: Identity, @Param('patientId', ParseUUIDPipe) patientId: string) {
    return this.assigned(identity, patientId, (tx) => tx.document.findMany({ where: { patientId },
      select: { id: true, kind: true, status: true, version: true, draft: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 }));
  }

  @Post('doctor/patients/:patientId/documents/:id/approve')
  approve(@CurrentIdentity() identity: Identity, @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string, @Body() input: ApprovalDto) {
    return this.assigned(identity, patientId, (tx, doctorId) => this.medical.reviewInScope(tx, doctorId, patientId, id, input.version, input.rows));
  }

  @Get('doctor/patients/:patientId/documents/:id/image')
  async image(@CurrentIdentity() identity: Identity, @Param('patientId', ParseUUIDPipe) patientId: string, @Param('id', ParseUUIDPipe) id: string) {
    const bytes = await this.assigned(identity, patientId, (tx, doctorId) => this.medical.imageInScope(tx, doctorId, patientId, id));
    return new StreamableFile(bytes, { type: 'image/jpeg', length: bytes.length });
  }

  @Post('doctor/patients/:patientId/documents/:id/reject')
  reject(@CurrentIdentity() identity: Identity, @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string, @Body() input: VersionDto) {
    return this.assigned(identity, patientId, (tx, doctorId) => this.medical.reviewInScope(tx, doctorId, patientId, id, input.version, null));
  }

  @Post('doctor/patients/:patientId/messages')
  message(@CurrentIdentity() identity: Identity, @Param('patientId', ParseUUIDPipe) patientId: string, @Body() input: DoctorMessageDto) {
    return this.assigned(identity, patientId, async (tx, doctorId) => {
      const message = await tx.doctorMessage.create({ data: { doctorId, patientId, message: input.message } });
      await patientAudit(tx, doctorId, message.id, 'doctor.message.created');
      return message;
    });
  }

  @Get('me/doctor-messages')
  async messages(@CurrentIdentity() identity: Identity) {
    const actor = await this.accounts.current(identity);
    return this.medical.scoped(actor.id, (tx, patientId) => tx.doctorMessage.findMany({ where: { patientId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 }));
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
