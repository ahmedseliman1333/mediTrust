import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Db, required } from './db.js';
import { lockEmergencyProfile, PatientData, patientAudit } from './patient-data.js';
import { sha256 } from './storage.js';

const anonymousActor = '00000000-0000-0000-0000-000000000000';

function key() {
  const value = process.env.EMERGENCY_KEY;
  if (!value || !/^[\da-f]{64}$/i.test(value)) throw new ServiceUnavailableException('Emergency sharing is not configured');
  return Buffer.from(value, 'hex');
}

function encode(token: string, patientId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(patientId));
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

function decode(value: string, patientId: string) {
  const data = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(patientId));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

function publicLink(token: string) {
  const url = new URL('/e', required('WEB_ORIGIN'));
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') throw new Error('Emergency links require HTTPS');
  url.hash = token;
  return url.href;
}

@Injectable()
export class Emergency {
  constructor(private readonly db: Db, private readonly patients: PatientData) {}

  current(userId: string) {
    return this.patients.scoped(userId, async (tx, patientId) => {
      const row = await tx.emergencyProfile.findUnique({ where: { patientId } });
      if (!row?.tokenEncrypted) return { active: false };
      await patientAudit(tx, userId, patientId, 'medical.emergency.card.read');
      return { active: true, url: publicLink(decode(row.tokenEncrypted, patientId)), summary: row.summary, publishedAt: row.publishedAt };
    });
  }

  publish(userId: string, ids: string[], name: string | undefined, rotate: boolean, versions?: number[]) {
    return this.patients.scoped(userId, async (tx, patientId) => {
      await lockEmergencyProfile(tx, patientId);
      const entries = await tx.medicalEntry.findMany({ where: { patientId, id: { in: ids }, archivedAt: null, kind: { in: ['ALLERGY', 'CONDITION', 'MEDICATION'] } },
        select: { id: true, version: true, kind: true, title: true, details: true, createdAt: true, editedAt: true, documentId: true } });
      if (!entries.length || entries.length !== ids.length) throw new BadRequestException('Select eligible entries from your timeline');
      if (versions && versions.length !== ids.length) throw new BadRequestException('Provide one version per selected entry');
      const expectedVersions = new Map(ids.map((id, index) => [id, versions?.[index] ?? 0]));
      if (entries.some((entry) => entry.version !== expectedVersions.get(entry.id))) {
        throw new ConflictException('The selected entries changed. Review them again before publishing.');
      }
      const summary = { name: name?.trim() || null, entries: entries.map((entry) => {
        const details = entry.details as Record<string, unknown>;
        return { kind: entry.kind, title: entry.title, dose: entry.kind === 'MEDICATION' && typeof details.dose === 'string' ? details.dose : null,
          reviewedAt: (entry.editedAt ?? entry.createdAt).toISOString(), source: entry.documentId ? 'DOCUMENT_REVIEW' : 'SELF_REPORTED' };
      }) };
      const previous = await tx.emergencyProfile.findUnique({ where: { patientId } });
      const token = !rotate && previous?.tokenEncrypted ? decode(previous.tokenEncrypted, patientId) : randomBytes(32).toString('base64url');
      const url = publicLink(token);
      const publishedAt = new Date();
      const data = { summary, publishedAt, sourceEntryIds: ids, tokenHash: sha256(token), tokenEncrypted: encode(token, patientId) };
      await tx.emergencyProfile.upsert({ where: { patientId }, create: { patientId, ...data }, update: data });
      await patientAudit(tx, userId, patientId, rotate ? 'medical.emergency.rotated' : 'medical.emergency.published');
      return { active: true, url, summary, publishedAt };
    });
  }

  revoke(userId: string) {
    return this.patients.scoped(userId, async (tx, patientId) => {
      await lockEmergencyProfile(tx, patientId);
      await tx.emergencyProfile.updateMany({ where: { patientId }, data: { tokenHash: null, tokenEncrypted: null } });
      await patientAudit(tx, userId, patientId, 'medical.emergency.revoked');
      return { active: false };
    });
  }

  async lookup(token: string) {
    if (process.env.EMERGENCY_PUBLIC_ENABLED === 'false' ||
        (process.env.NODE_ENV === 'production' && process.env.EMERGENCY_PUBLIC_ENABLED !== 'true')) {
      throw new ServiceUnavailableException('Emergency card lookup is temporarily unavailable');
    }
    const [row] = await this.db.$queryRaw<{ patient_id: string; summary: unknown; published_at: Date }[]>`
      SELECT * FROM public.lookup_emergency(${sha256(token)})`;
    if (!row) throw new NotFoundException('Emergency card unavailable');
    await patientAudit(this.db, anonymousActor, row.patient_id, 'medical.emergency.scanned');
    return { summary: row.summary, publishedAt: row.published_at };
  }
}
