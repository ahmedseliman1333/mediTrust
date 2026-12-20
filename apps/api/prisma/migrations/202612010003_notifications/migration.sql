CREATE TABLE "DeviceToken" (
  id uuid PRIMARY KEY, "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "installationId" uuid NOT NULL UNIQUE, token text NOT NULL UNIQUE CHECK (char_length(token) BETWEEN 16 AND 4096),
  platform text NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  "lastSeen" timestamptz(3) NOT NULL DEFAULT now(), "createdAt" timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX "DeviceToken_userId_idx" ON "DeviceToken" ("userId");
CREATE TABLE "NotificationPreference" (
  "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  type text NOT NULL CHECK (type IN ('document_approved','document_rejected','doctor_reply','appointment_reminder','support_reply')),
  enabled boolean NOT NULL DEFAULT true, PRIMARY KEY ("userId", type)
);
CREATE TABLE "Notification" (
  id uuid PRIMARY KEY, "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  type text NOT NULL CHECK (type IN ('document_approved','document_rejected','doctor_reply','appointment_reminder','support_reply')),
  "resourceId" uuid NOT NULL, "eventKey" text NOT NULL UNIQUE,
  "availableAt" timestamptz(3) NOT NULL, "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
  "readAt" timestamptz(3), "canceledAt" timestamptz(3)
);
CREATE INDEX "Notification_userId_availableAt_idx" ON "Notification" ("userId", "availableAt");
CREATE TABLE "NotificationOutbox" (
  "notificationId" uuid PRIMARY KEY REFERENCES "Notification"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "dispatchedAt" timestamptz(3)
);
CREATE TABLE "NotificationDelivery" (
  "notificationId" uuid NOT NULL REFERENCES "Notification"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "deviceId" uuid NOT NULL REFERENCES "DeviceToken"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  attempts integer NOT NULL DEFAULT 0, "nextAttemptAt" timestamptz(3) NOT NULL DEFAULT now(),
  "leaseId" uuid, "leaseUntil" timestamptz(3), "sentAt" timestamptz(3), "failedAt" timestamptz(3), "fcmMessageId" text,
  PRIMARY KEY ("notificationId", "deviceId")
);
CREATE INDEX "NotificationDelivery_nextAttemptAt_leaseUntil_idx" ON "NotificationDelivery" ("nextAttemptAt", "leaseUntil");

ALTER TABLE "DeviceToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "NotificationPreference" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "NotificationOutbox" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "NotificationDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY device_owner ON "DeviceToken" TO medical_runtime USING ("userId"::text = current_setting('medical.notification_user', true)) WITH CHECK ("userId"::text = current_setting('medical.notification_user', true));
CREATE POLICY preference_owner ON "NotificationPreference" TO medical_runtime USING ("userId"::text = current_setting('medical.notification_user', true)) WITH CHECK ("userId"::text = current_setting('medical.notification_user', true));
CREATE POLICY notification_owner ON "Notification" TO medical_runtime USING ("userId"::text = current_setting('medical.notification_user', true));
CREATE POLICY worker_devices ON "DeviceToken" TO medical_worker USING (true);
CREATE POLICY worker_preferences ON "NotificationPreference" FOR SELECT TO medical_worker USING (true);
CREATE POLICY worker_notifications ON "Notification" TO medical_worker USING (true);
CREATE POLICY worker_outbox ON "NotificationOutbox" TO medical_worker USING (true);
CREATE POLICY worker_delivery ON "NotificationDelivery" TO medical_worker USING (true);
GRANT SELECT, INSERT, UPDATE (token, platform, "lastSeen"), DELETE ON "DeviceToken" TO medical_runtime;
GRANT SELECT, INSERT, UPDATE (enabled) ON "NotificationPreference" TO medical_runtime;
GRANT SELECT, UPDATE ("readAt") ON "Notification" TO medical_runtime;
GRANT SELECT, DELETE ON "DeviceToken" TO medical_worker;
GRANT SELECT ON "NotificationPreference" TO medical_worker;
GRANT SELECT (id, "userId", type, "availableAt", "canceledAt"), DELETE ON "Notification" TO medical_worker;
GRANT SELECT, UPDATE ("dispatchedAt") ON "NotificationOutbox" TO medical_worker;
GRANT SELECT, INSERT, UPDATE ON "NotificationDelivery" TO medical_worker;

CREATE FUNCTION public.enqueue_patient_notification(recipient uuid, category text, resource uuid, event_key text, scheduled timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE event_id uuid;
BEGIN
  INSERT INTO public."Notification" (id, "userId", type, "resourceId", "eventKey", "availableAt")
    VALUES (gen_random_uuid(), recipient, category, resource, event_key, scheduled)
    ON CONFLICT ("eventKey") DO NOTHING RETURNING id INTO event_id;
  IF event_id IS NOT NULL THEN INSERT INTO public."NotificationOutbox" ("notificationId") VALUES (event_id); END IF;
END; $$;
REVOKE ALL ON FUNCTION public.enqueue_patient_notification(uuid,text,uuid,text,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.notification_document_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('APPROVED','REJECTED') THEN
    PERFORM public.enqueue_patient_notification(p."userId", CASE WHEN NEW.status = 'APPROVED' THEN 'document_approved' ELSE 'document_rejected' END,
      NEW.id, 'document:' || NEW.id || ':' || NEW.version, now()) FROM public."PatientProfile" p WHERE p.id = NEW."patientId";
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.notification_document_event() FROM PUBLIC;
CREATE TRIGGER notification_document AFTER UPDATE OF status ON "Document" FOR EACH ROW EXECUTE FUNCTION public.notification_document_event();

CREATE FUNCTION public.notification_doctor_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.enqueue_patient_notification(p."userId", 'doctor_reply', NEW.id, 'doctor:' || NEW.id, now()) FROM public."PatientProfile" p WHERE p.id = NEW."patientId";
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.notification_doctor_event() FROM PUBLIC;
CREATE TRIGGER notification_doctor_message AFTER INSERT ON "DoctorMessage" FOR EACH ROW EXECUTE FUNCTION public.notification_doctor_event();

CREATE FUNCTION public.notification_support_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.enqueue_patient_notification(r."userId", 'support_reply', NEW."requestId", 'support:' || NEW.id, now()) FROM public."SupportRequest" r WHERE r.id = NEW."requestId";
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.notification_support_event() FROM PUBLIC;
CREATE TRIGGER notification_support_message AFTER INSERT ON "SupportMessage" FOR EACH ROW EXECUTE FUNCTION public.notification_support_event();

CREATE FUNCTION public.notification_task_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE reminder integer;
DECLARE scheduled timestamptz;
DECLARE recipient uuid;
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    UPDATE public."Notification" SET "canceledAt" = now() WHERE type = 'appointment_reminder' AND "resourceId" = OLD.id AND "availableAt" > now() AND "canceledAt" IS NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.kind = 'APPOINTMENT' AND NEW."completedAt" IS NULL THEN
    SELECT "userId" INTO recipient FROM public."PatientProfile" WHERE id = NEW."patientId";
    FOREACH reminder IN ARRAY ARRAY[24,1] LOOP
      scheduled := NEW."dueAt" - make_interval(hours => reminder);
      IF scheduled > now() THEN
        PERFORM public.enqueue_patient_notification(recipient, 'appointment_reminder', NEW.id, 'task:' || NEW.id || ':' || reminder || ':' || extract(epoch FROM NEW."dueAt"), scheduled);
        UPDATE public."Notification" SET "canceledAt" = NULL WHERE "eventKey" = 'task:' || NEW.id || ':' || reminder || ':' || extract(epoch FROM NEW."dueAt") AND "availableAt" > now();
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.notification_task_event() FROM PUBLIC;
CREATE TRIGGER notification_task AFTER INSERT OR UPDATE OF "completedAt", "dueAt" OR DELETE ON "PersonalTask" FOR EACH ROW EXECUTE FUNCTION public.notification_task_event();

CREATE FUNCTION public.purge_disabled_devices() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW."disabledAt" IS NOT NULL THEN DELETE FROM public."DeviceToken" WHERE "userId" = NEW.id; END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.purge_disabled_devices() FROM PUBLIC;
CREATE TRIGGER purge_disabled_devices AFTER UPDATE OF "disabledAt" ON "User" FOR EACH ROW EXECUTE FUNCTION public.purge_disabled_devices();
