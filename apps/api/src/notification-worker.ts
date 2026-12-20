import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { cert, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { workerDatabase } from './extraction.js';
import { required } from './db.js';
import type { PrismaClient } from './generated/prisma/client.js';

type Delivery = { notificationId: string; deviceId: string; token: string; type: string; attempts: number };
type Sender = (token: string, data: { eventId: string; type: string }) => Promise<string>;

export class NotificationWorker {
  constructor(private readonly db: PrismaClient, private readonly send: Sender) {}

  async dispatch() {
    return this.db.$transaction(async (tx) => {
      const events = await tx.$queryRaw<{ id: string }[]>`SELECT n.id FROM "NotificationOutbox" o JOIN "Notification" n ON n.id = o."notificationId"
        WHERE o."dispatchedAt" IS NULL AND n."availableAt" <= now() AND n."canceledAt" IS NULL
        ORDER BY n."availableAt", n.id LIMIT 50 FOR UPDATE OF o SKIP LOCKED`;
      for (const event of events) {
        await tx.$executeRaw`INSERT INTO "NotificationDelivery" ("notificationId", "deviceId")
          SELECT n.id, d.id FROM "Notification" n JOIN "DeviceToken" d ON d."userId" = n."userId"
          LEFT JOIN "NotificationPreference" p ON p."userId" = n."userId" AND p.type = n.type
          WHERE n.id = ${event.id}::uuid AND n."canceledAt" IS NULL AND COALESCE(p.enabled, true)
          ON CONFLICT DO NOTHING`;
        await tx.notificationOutbox.update({ where: { notificationId: event.id }, data: { dispatchedAt: new Date() } });
      }
      return events.length;
    });
  }

  async tick() {
    await this.dispatch();
    const leaseId = randomUUID();
    const delivery = await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Delivery[]>`SELECT l."notificationId", l."deviceId", d.token, n.type, l.attempts
        FROM "NotificationDelivery" l JOIN "Notification" n ON n.id = l."notificationId" JOIN "DeviceToken" d ON d.id = l."deviceId"
        LEFT JOIN "NotificationPreference" p ON p."userId" = n."userId" AND p.type = n.type
        WHERE l."sentAt" IS NULL AND l."failedAt" IS NULL AND l."nextAttemptAt" <= now()
        AND (l."leaseUntil" IS NULL OR l."leaseUntil" < now()) AND n."canceledAt" IS NULL
        AND d."userId" = n."userId" AND COALESCE(p.enabled, true)
        ORDER BY l."nextAttemptAt", l."notificationId", l."deviceId" LIMIT 1 FOR UPDATE OF l SKIP LOCKED`;
      const row = rows[0];
      if (!row) return null;
      await tx.notificationDelivery.update({ where: { notificationId_deviceId: { notificationId: row.notificationId, deviceId: row.deviceId } },
        data: { leaseId, leaseUntil: new Date(Date.now() + 300_000), attempts: { increment: 1 } } });
      return row;
    });
    if (!delivery) return false;
    const where = { notificationId: delivery.notificationId, deviceId: delivery.deviceId, leaseId };
    const attempts = delivery.attempts + 1;
    if (attempts > 8) {
      await this.db.notificationDelivery.updateMany({ where, data: { failedAt: new Date(), leaseId: null, leaseUntil: null } });
      return true;
    }
    try {
      const messageId = await this.send(delivery.token, { eventId: delivery.notificationId, type: delivery.type });
      await this.db.notificationDelivery.updateMany({ where, data: { sentAt: new Date(), fcmMessageId: messageId, leaseId: null, leaseUntil: null } });
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/installation-id-not-registered'].includes(code)) {
        await this.db.deviceToken.deleteMany({ where: { id: delivery.deviceId, token: delivery.token } });
      } else {
        const delay = Math.min(60 * 60_000, 30_000 * 2 ** (attempts - 1));
        await this.db.notificationDelivery.updateMany({ where, data: { leaseId: null, leaseUntil: null,
          nextAttemptAt: new Date(Date.now() + delay), ...(attempts >= 8 ? { failedAt: new Date() } : {}) } });
      }
    }
    return true;
  }

  async cleanup() {
    await this.db.$executeRaw`DELETE FROM "Notification" WHERE "availableAt" < now() - interval '90 days'`;
  }
}

export async function startNotificationWorker() {
  const credential = JSON.parse(required('FIREBASE_SERVICE_ACCOUNT_JSON'));
  const app = initializeApp({ credential: cert(credential) });
  const messaging = getMessaging(app);
  const db = workerDatabase();
  const worker = new NotificationWorker(db, (token, data) => messaging.send({ fid: token, data,
    android: { priority: 'high', ttl: 3600_000 }, apns: { headers: { 'apns-push-type': 'background', 'apns-priority': '5' }, payload: { aps: { contentAvailable: true } } },
    webpush: { headers: { TTL: '3600' } } }));
  let stopping = false;
  let nextCleanup = 0;
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; });
  try {
    while (!stopping) {
      try {
        if (Date.now() >= nextCleanup) {
          await worker.cleanup();
          nextCleanup = Date.now() + 24 * 60 * 60_000;
        }
        if (!await worker.tick()) await pause(1500);
      } catch {
        console.error('Notification worker retrying after a processing failure');
        await pause(5000);
      }
    }
  } finally {
    await db.$disconnect();
  }
}
