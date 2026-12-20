import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { Db } from './db.js';
import { Prisma, type DocumentKind, type EntryKind, type TaskKind } from './generated/prisma/client.js';
import type { OcrSelection } from './ocr-policy.js';
import { PrivateImages, safeImage, sha256 } from './storage.js';

export const detailKeys = ['strength', 'dose', 'frequency', 'duration', 'value', 'unit', 'range', 'note'] as const;
type DetailKey = typeof detailKeys[number];
export type Details = Partial<Record<DetailKey, string | null>>;
export type ExtractedRow = { title: string | null; details: Details };
export type EntryInput = { kind: EntryKind; title: string; details?: unknown; occurredOn?: string };

const entrySelect = { id: true, kind: true, title: true, details: true, occurredOn: true, createdAt: true,
  documentId: true, editedAt: true, archivedAt: true, version: true } as const;
const docSelect = { id: true, kind: true, status: true, createdAt: true, version: true, draft: true, provider: true,
  requestedProvider: true } as const;
const taskSelect = { id: true, kind: true, title: true, dueAt: true, completedAt: true } as const;
const activityActions = ['medical.entry.created', 'medical.entry.edited', 'medical.entry.archived', 'medical.entry.restored',
  'medical.timeline.exported', 'medical.document.created', 'medical.document.approved',
  'medical.document.rejected', 'medical.emergency.published', 'medical.emergency.rotated', 'medical.emergency.revoked',
  'medical.task.created', 'medical.task.completed', 'medical.task.reopened'];

export function validatedDetails(value: unknown): Details {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Invalid details');
  const pairs = Object.entries(value);
  if (pairs.some(([key, field]) => !detailKeys.includes(key as DetailKey) ||
      (field !== null && (typeof field !== 'string' || field.length > 500)))) {
    throw new BadRequestException('Invalid details');
  }
  return Object.fromEntries(pairs.map(([key, field]) => [key, typeof field === 'string' ? field.trim() || null : null]));
}

function dateOrNull(value?: string) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Use a valid date in YYYY-MM-DD format');
  }
  return date;
}

export async function patientAudit(tx: Prisma.TransactionClient, userId: string, resourceId: string, action: string) {
  await tx.auditEvent.create({ data: { actorId: userId, resourceId, action }, select: { id: true } });
}

export async function lockEmergencyProfile(tx: Prisma.TransactionClient, patientId: string) {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${patientId}, 0))) AS lock`;
}

@Injectable()
export class PatientData {
  private readonly storage = new PrivateImages();

  constructor(private readonly db: Db) {}

  scoped<T>(userId: string, action: (tx: Prisma.TransactionClient, patientId: string) => Promise<T>) {
    return this.db.$transaction(async (tx) => {
      const profile = await tx.patientProfile.findUnique({ where: { userId }, select: { id: true } });
      if (!profile) throw new NotFoundException();
      await tx.$queryRaw`SELECT set_config('medical.patient_id', ${profile.id}, true)`;
      return action(tx, profile.id);
    });
  }

  entries(userId: string, after?: string, query?: string, kind?: EntryKind, archived = false, emergencyOnly = false) {
    return this.scoped(userId, async (tx, patientId) => {
      const anchor = after && await tx.medicalEntry.findFirst({ where: { id: after, patientId }, select: { id: true, createdAt: true } });
      if (after && !anchor) throw new NotFoundException();
      const literal = query?.replace(/[\\%_]/g, '\\$&');
      const rows = await tx.medicalEntry.findMany({ where: { patientId, kind: emergencyOnly ? { not: 'LAB_RESULT' } : kind, archivedAt: archived ? { not: null } : null,
        title: literal ? { contains: literal, mode: 'insensitive' } : undefined, ...(anchor ? { OR: [
        { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } },
      ] } : {}) }, select: entrySelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51 });
      await patientAudit(tx, userId, patientId, 'medical.timeline.read');
      return { items: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null };
    });
  }

  exportTimeline(userId: string) {
    return this.scoped(userId, async (tx, patientId) => {
      const entries = await tx.medicalEntry.findMany({ where: { patientId }, select: entrySelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5001 });
      if (entries.length > 5000) throw new PayloadTooLargeException('Medical history exceeds the download limit');
      await patientAudit(tx, userId, patientId, 'medical.timeline.exported');
      return { exportedAt: new Date().toISOString(), entries };
    });
  }

  overview(userId: string) {
    return this.scoped(userId, async (tx, patientId) => {
      const entries = await tx.medicalEntry.groupBy({ by: ['kind'], where: { patientId, archivedAt: null }, _count: true });
      const documents = await tx.document.groupBy({ by: ['status'], where: { patientId }, _count: true });
      const openTasks = await tx.personalTask.count({ where: { patientId, completedAt: null } });
      return {
        entries: Object.fromEntries(entries.map((row) => [row.kind, row._count])),
        documents: Object.fromEntries(documents.map((row) => [row.status, row._count])),
        openTasks,
      };
    });
  }

  activity(userId: string) {
    return this.scoped(userId, (tx, patientId) => tx.auditEvent.findMany({
      where: { OR: [{ actorId: userId, action: { in: activityActions } }, { resourceId: patientId, action: 'medical.emergency.scanned' }] },
      select: { id: true, action: true, createdAt: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50,
    }));
  }

  tasks(userId: string) {
    return this.scoped(userId, async (tx, patientId) => {
      const open = await tx.personalTask.findMany({ where: { patientId, completedAt: null }, select: taskSelect,
        orderBy: [{ dueAt: 'asc' }, { id: 'asc' }], take: 100 });
      const completed = await tx.personalTask.findMany({ where: { patientId, completedAt: { not: null } }, select: taskSelect,
        orderBy: [{ completedAt: 'desc' }, { id: 'desc' }], take: 50 });
      return { open, completed };
    });
  }

  addTask(userId: string, data: { kind: TaskKind; title: string; dueAt: string }) {
    return this.scoped(userId, async (tx, patientId) => {
      const task = await tx.personalTask.create({ data: { ...data, dueAt: new Date(data.dueAt), patientId }, select: taskSelect });
      await patientAudit(tx, userId, task.id, 'medical.task.created');
      return task;
    });
  }

  setTask(userId: string, id: string, completed: boolean) {
    return this.scoped(userId, async (tx, patientId) => {
      const updated = await tx.personalTask.updateMany({ where: { id, patientId, completedAt: completed ? null : { not: null } },
        data: { completedAt: completed ? new Date() : null } });
      const task = await tx.personalTask.findFirst({ where: { id, patientId }, select: taskSelect });
      if (!task) throw new NotFoundException();
      if (updated.count) await patientAudit(tx, userId, task.id, completed ? 'medical.task.completed' : 'medical.task.reopened');
      return task;
    });
  }

  add(userId: string, input: EntryInput) {
    return this.scoped(userId, async (tx, patientId) => {
      const row = await tx.medicalEntry.create({ data: { patientId, kind: input.kind, title: input.title,
        details: validatedDetails(input.details), occurredOn: dateOrNull(input.occurredOn), reviewedBy: userId }, select: entrySelect });
      await patientAudit(tx, userId, row.id, 'medical.entry.created');
      return row;
    });
  }

  edit(userId: string, id: string, version: number, input: EntryInput) {
    return this.changeEntry(userId, id, version, 'medical.entry.edited', (current) => {
      if (current.archivedAt) throw new ConflictException('Restore the entry before editing it');
      if (current.kind !== input.kind) throw new BadRequestException('The entry kind must stay the same');
      return { title: input.title, details: validatedDetails(input.details), occurredOn: dateOrNull(input.occurredOn), editedAt: new Date() };
    });
  }

  archive(userId: string, id: string, version: number, archived: boolean) {
    return this.changeEntry(userId, id, version, archived ? 'medical.entry.archived' : 'medical.entry.restored',
      (current) => !!current.archivedAt === archived ? null : { archivedAt: archived ? new Date() : null });
  }

  private changeEntry(userId: string, id: string, version: number, action: string,
    change: (current: Prisma.MedicalEntryGetPayload<{ select: typeof entrySelect }>) => Prisma.MedicalEntryUpdateInput | null) {
    return this.scoped(userId, async (tx, patientId) => {
      await lockEmergencyProfile(tx, patientId);
      const current = await tx.medicalEntry.findFirst({ where: { id, patientId }, select: entrySelect });
      if (!current) throw new NotFoundException();
      if (current.version !== version) throw new ConflictException('The entry changed. Reload and try again.');
      const data = change(current);
      if (!data) return current;
      const updated = await tx.medicalEntry.update({ where: { id, patientId }, data: { ...data, version: { increment: 1 } }, select: entrySelect });
      await patientAudit(tx, userId, id, action);
      if (!current.archivedAt) {
        // A published snapshot needs new consent when one of its entries changes. Old snapshots lack source IDs.
        const revoked = await tx.emergencyProfile.updateMany({ where: { patientId, tokenHash: { not: null },
          OR: [{ sourceEntryIds: { has: id } }, { sourceEntryIds: { isEmpty: true } }] },
          data: { tokenHash: null, tokenEncrypted: null } });
        if (revoked.count) await patientAudit(tx, userId, patientId, 'medical.emergency.revoked');
      }
      return updated;
    });
  }

  listDocuments(userId: string) {
    return this.scoped(userId, (tx, patientId) => tx.document.findMany({ where: { patientId }, select: docSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 }));
  }

  async upload(userId: string, kind: DocumentKind, bytes: unknown, contentType: string, selection: OcrSelection) {
    const normalized = await safeImage(bytes, contentType);
    const digest = sha256(normalized);
    const objectKey = await this.scoped(userId, async (_tx, patientId) => `${patientId}/${kind}/${digest}.jpg`);
    await this.storage.save(objectKey, normalized);
    return this.scoped(userId, async (tx, patientId) => {
      const inserted = await tx.$executeRaw`INSERT INTO "Document"
        (id, "patientId", kind, "objectKey", sha256, "requestedProvider", "externalConsentAt")
        VALUES (${randomUUID()}::uuid, ${patientId}::uuid, ${kind}::"DocumentKind", ${objectKey}, ${digest},
          ${selection.provider}::"OcrProvider", ${selection.externalConsentAt}) ON CONFLICT DO NOTHING`;
      const doc = await tx.document.findUniqueOrThrow({ where: { patientId_kind_sha256: { patientId, kind, sha256: digest } }, select: docSelect });
      if (!inserted && selection.explicit && (doc.requestedProvider ?? 'manual') !== selection.provider) {
        throw new ConflictException('This image is already registered with a different processing provider');
      }
      if (inserted) await patientAudit(tx, userId, doc.id, 'medical.document.created');
      return doc;
    });
  }

  async image(userId: string, id: string) {
    const file = await this.scoped(userId, async (tx, patientId) => {
      const document = await tx.document.findFirst({ where: { id, patientId }, select: { objectKey: true, sha256: true } });
      if (!document) throw new NotFoundException();
      await patientAudit(tx, userId, id, 'medical.document.read');
      return document;
    });
    return this.storage.read(file.objectKey, file.sha256);
  }

  async imageInScope(tx: Prisma.TransactionClient, userId: string, patientId: string, id: string) {
    const document = await tx.document.findFirst({ where: { id, patientId }, select: { objectKey: true, sha256: true } });
    if (!document) throw new NotFoundException();
    const bytes = await this.storage.read(document.objectKey, document.sha256);
    await patientAudit(tx, userId, id, 'medical.document.read');
    return bytes;
  }

  review(userId: string, id: string, version: number, rows: EntryInput[] | null) {
    return this.scoped(userId, (tx, patientId) => this.reviewInScope(tx, userId, patientId, id, version, rows));
  }

  async reviewInScope(tx: Prisma.TransactionClient, userId: string, patientId: string, id: string, version: number, rows: EntryInput[] | null) {
      const doc = await tx.document.findFirst({ where: { id, patientId }, select: docSelect });
      if (!doc) throw new NotFoundException();
      const kind = doc.kind === 'PRESCRIPTION' ? 'MEDICATION' : 'LAB_RESULT';
      if (rows?.some((row) => row.kind !== kind)) throw new BadRequestException('Entry kind must match the document');
      const target = rows ? 'APPROVED' : 'REJECTED';
      const updated = await tx.document.updateMany({ where: { id, patientId, status: 'REVIEW', version }, data: {
        status: target, version: { increment: 1 },
      } });
      if (!updated.count) {
        if (doc.status === target && doc.version === version + 1) return doc;
        throw new ConflictException('Review no longer matches the current document');
      }
      if (rows) await tx.medicalEntry.createMany({ data: rows.map((row) => ({
        patientId, reviewedBy: userId, documentId: id, kind, title: row.title, details: validatedDetails(row.details),
        occurredOn: dateOrNull(row.occurredOn),
      })) });
      await patientAudit(tx, userId, id, rows ? 'medical.document.approved' : 'medical.document.rejected');
      return tx.document.findUniqueOrThrow({ where: { id }, select: docSelect });
  }
}
