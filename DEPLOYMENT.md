# نشر بوابة ملفي وقبولها

## النشر من GitHub إلى EC2

يبني GitHub Actions صورتين من نفس الإصدار على Docker Hub. صورة التشغيل تخدم React والـAPI وتشغّل الـworker بأمر منفصل. صورة المهاجرات تطبّق Prisma بحساب قاعدة بيانات مستقل. يدعم النشر أجهزة EC2 من نوع AMD64 أو ARM64. افتراض الإنتاج هنا EC2 لتشغيل الحاويات وRDS PostgreSQL خاص وS3 خاص للصور.

### GitHub وDocker Hub

1. ارفع محتوى `medical-insurance-portal` كجذر ريبو GitHub. أنشئ مستودع صور خاص في Docker Hub، مثل `your-namespace/medical-portal`.
2. في إعدادات Actions على GitHub، اعمل متغيرين `DOCKERHUB_USERNAME` و`DOCKERHUB_IMAGE`. قيمة التاني تكون مثل `your-namespace/medical-portal`. أضف رمز Docker Hub بصلاحية الدفع كـSecret باسم `DOCKERHUB_TOKEN`. لا تكتب الرموز في ملفات المشروع. [ربط البناء بـDocker Hub](https://docs.docker.com/build/ci/github-actions/)
3. بعد دفع الكود إلى GitHub، ادفع tag إصدار مثل `v1.0.0`. مسار Actions يفحص الاعتمادات، ويشغّل اختبارات PostgreSQL، ويبني ويختبر حاويات التشغيل، ثم يرفع `:v1.0.0` و`:v1.0.0-migrate`. استخدم tag جديد لكل إصدار.

   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```

   للتشغيل اليدوي، افتح **Actions → Publish portal images to Docker Hub → Run workflow** على الفرع الافتراضي، وأدخل `tagname` في `image_tag`. مع اختيار `publish_images`، ينشر GitHub `:tagname` و`:tagname-migrate` في المستودع المحدد في `DOCKERHUB_IMAGE`. ألغِ الاختيار لتشغيل الاختبارات وبناء الحاويات التجريبية فقط.

### تجهيز EC2

1. جهّز خادم Linux عليه Docker Engine وCompose. وجّه نطاق البوابة لعنوان EC2 الثابت. اسمح لـHTTP وHTTPS على 80 و443، واقصر SSH على عنوان الإدارة أو استخدم Systems Manager. خادم RDS يكون خاصًا، ومنفذ 5432 يسمح بالاتصال من مجموعة أمان EC2. [قواعد أمان EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-rules-reference.html) · [اتصال RDS بمجموعة أمان](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.RDSSecurityGroups.html)
2. جهّز على RDS قاعدة `medical_portal` بحساب `medical_owner` للمهاجرات، وحسابَي `medical_runtime` و`medical_worker` بصلاحيات دخول عادية وكلمات مرور مختلفة. المهاجرات تضيف صلاحيات الجدول والسياسات المطلوبة. استخدم الـendpoint الرسمي لقاعدة RDS وشهادة AWS، مع TLS. [شهادة RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html) · [اتصال PostgreSQL عبر TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)
3. على EC2، جهّز نسخة من الريبو وسجّل دخول Docker Hub برمز قراءة مخصص للخادم. انسخ قوالب الإعداد واضبط القيم على الخادم. احفظ عنوان النطاق وأسماء الصور في `.env.ec2`، وخلي أسرار كل خدمة في ملفها الخاص. اضبط الأذونات قبل كتابة الأسرار. الكود المصدري ومجلدات البناء مستبعد منها ملفات إعداد الإنتاج.

   ```bash
   umask 077
   cp infra/ec2/compose.env.example .env.ec2
   cp infra/ec2/env/api.env.example infra/ec2/env/api.env
   cp infra/ec2/env/worker.env.example infra/ec2/env/worker.env
   cp infra/ec2/env/migration.env.example infra/ec2/env/migration.env
   mkdir -p infra/ec2/certs
   curl -fsSLo infra/ec2/certs/rds-ca.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
   chmod 644 infra/ec2/certs/rds-ca.pem
   docker login --username YOUR_DOCKERHUB_USERNAME
   ```

4. اضبط OIDC وSMTP ومفاتيح الجلسات والطوارئ، واسم bucket وKMS في ملفات الخدمة. اربط كل خدمة بهوية S3 محدودة منفصلة. الـAPI يحتاج `GetObject` و`PutObject` ومعالجة KMS للقراءة والكتابة. العامل يحتاج `GetObject` و`kms:Decrypt`. إعداد Compose يمنع SDK من استخدام بيانات تعريف مثيل EC2 تلقائيًا، ويقرأ بيانات الاعتماد من إعداد الخدمة. Caddy يدير شهادة HTTPS تلقائيًا بعد توجيه DNS، ويحفظها في وحدة تخزين. [HTTPS التلقائي في Caddy](https://caddyserver.com/docs/automatic-https)
5. اضبط صُور الإصدار في `.env.ec2` ثم شغّل النشر من جذر المشروع. السكربت يسحب الصور، ويطبّق المهاجرات، ويشغّل الـAPI والعامل وCaddy، ويتحقق من نقطة الجاهزية عبر HTTPS. شغّل نفس الأمر عند تغيير الـtag في `.env.ec2` إلى إصدار جديد.

   ```bash
   bash infra/ec2/deploy.sh
   curl --fail --show-error https://portal.example.com/v1/health
   ```

أسرار المهاجرات وSMTP وOIDC تخص الخدمات التي تستخدمها. منافذ قاعدة البيانات وحاوية الـAPI داخلية، والبوابة بتدخل من Caddy. لاختبار الموبايل بعد استقرار HTTPS، ابنه بعنوان النطاق وهوية الموبايل حسب [دليل Flutter](apps/mobile/README.md).

## إعداد بيئة الاختبار والإنتاج

استخدم [إعداد هوية الإنتاج](infra/identity/README.md) لتوليد إعداد `medical` بعنوان HTTPS ثابت ومزوّد بريد معتمد. مرّر إعدادات الهوية والبريد في بيئة الخدمات من مخزن الأسرار.

- شغّل PostgreSQL ونطاق HTTPS ثابت وSMTP آمن ومزوّد OIDC مع MFA. استخدم نفس أصل الويب للـAPI وواجهة React. جهّز عميلَي الهوية للويب والموبايل، وراجع مستندات تشغيلهما في README. شغّل الـAPI والـworker كخدمتين مستقلتين من نفس صورة Docker. أمر العامل `node dist/worker.js`.
- لحسابات الإيميل وكلمة المرور استخدم Keycloak بإصدار أمان مدعوم، واضبط SMTP داخل realm `medical` نفسه لتأكيد الإيميل واسترجاع كلمة المرور. فعّل تسجيل المستخدمين بالبريد وتأكيده واسترجاع كلمة المرور، واضبط مسار **Medical reset password** على اختيار المستخدم وإرسال رسالة وتغيير كلمة المرور مع طلب دخول جديد. مسار الاسترجاع يستبقي رمز التحقق بخطوتين. اختبار Compose المحلي يستخدم Mailpit على loopback. إعداد الإنتاج يحتاج مرسلًا موثّقًا وخدمة بريد فعلية. تفعيل Google يحتاج عميل OAuth وعنوان تحويل HTTPS بنطاق عام. [دليل إدارة Keycloak](https://www.keycloak.org/docs/26.8.2/server_admin/)
- أنشئ حساب migrations وحسابَي `medical_runtime` و`medical_worker` بمفاتيح مختلفة، وبصلاحيات قاعدة البيانات الموجودة في `apps/api/prisma/migrations`. استخدم الـCLI من بيئة بناء لنشر الـmigrations، ثم أعطِ كل خدمة رابط قاعدة البيانات الخاص بها. عيّن `EMERGENCY_PUBLIC_ENABLED=false` إلى أن تكتمل اختبارات ما قبل الإطلاق.
- فعّل `rds.force_ssl` واستخدم عنوان RDS الرسمي وشهادة AWS. الـAPI والعامل في الإنتاج يطلبان `sslmode=verify-full` للتحقق من الشهادة واسم الخادم. تحقق في AWS من `StorageEncrypted` للقاعدة والنسخ الاحتياطية واللقطات، ومن تشفير أقراص EBS اللي عليها بيانات محفوظة. [تشفير RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.Encryption.html) · [TLS في PostgreSQL على RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html)
- أنشئ bucket خاص بـS3 مع Block Public Access ومفتاح KMS. فعّل إصدار الكائنات. حساب الـAPI يحتاج كتابة وقراءة الكائنات ضمن bucket الصور فقط، وحساب العامل يحتاج القراءة فقط. طبّق سياسة قبول الكتابة المشروطة `If-None-Match` لحماية النسخ المعالجة من الاستبدال. جهّز معالجة الكائنات اليتيمة وفترات الاحتفاظ ضمن سياسة تخزين معتمدة.
- خزّن مفاتيح الجلسات والطوارئ والتخزين ومفاتيح المزوّد في خدمة أسرار. افصل البيئات بحسابات خدمة وقواعد بيانات وbuckets مختلفة. امنع تسجيل أجسام طلبات الـAPI، وهيدرز الجلسات، ورموز الدعوة، واستعلامات callback في الوكيل ونظام مراقبة الأخطاء. اضبط قاعدة البيانات على إخفاء قيم المعاملات في سجلات الأخطاء. سجل التدقيق يحفظ مُعرّفات وأحداثًا فقط.
- اضبط حدود الطلبات على بوابة الوصول لحسابات العضوية ورفع الصور وملخص الطوارئ. الـAPI يضيف حدودًا لكل عملية تشغيل لمسارات بدء تسجيل الدخول والبحث عن ملخص الطوارئ. اضبط حدود محاولات كلمة المرور في مزوّد الهوية. شغّل مراقبة الجاهزية وفشل معالجة الصور وزمن الطابور، واختبر وصول التنبيهات للمسؤول المناوب.
- اترك `OCR_AVAILABLE_PROVIDERS` فارغًا إلى أن تجهّز نموذجًا محليًا أو تعتمد مزوّدًا خارجيًا. عيّن نفس القائمة و`OCR_EXTERNAL_APPROVED` في بيئتَي الـAPI والعامل. يتطلب كل رفع خارجي موافقة صاحب الملف. مفاتيح المزوّد موجودة في بيئة العامل فقط. فعّل allowlist لاتصالات العامل يطابق التخزين والمزوّد المعتمدين. لخيار Ollama اقصر الوصول على شبكة العامل الخاصة وعطّل اتصال خدمة Ollama بالسحابة.
- بعد `npm run build:api`، شغّل `node apps/api/test/ocr-benchmark.mjs` للتحقق من أربع عينات مطبوعة اصطناعية بالعربي والإنجليزي. اختبار التشغيل الفعلي يستخدم الخيار `--live` مع `OPENAI_API_KEY` و`OPENAI_OCR_MODEL` من بيئة اختبار مخصّصة، ويخرج تطابق الحقول وزمن المعالجة لكل عينة. استخدم مجموعة خط يد تجريبية أكبر قبل اعتماد المزوّد.

## النسخ الاحتياطي والاسترجاع

تشغّل GitHub Actions تجربة استرجاع على قاعدة مؤقتة وبيانات اصطناعية. التحقق يغطي تشفير الأرشيف والتحقق منه قبل الاسترجاع، وإعادة إلغاء بطاقة اتلغت بعد نقطة النسخ، وبقاء سياسة عزل السجلات بعد الاسترجاع. نفّذ خطوات AWS التالية في بيئة قبول معزولة للتحقق من نسخ RDS وS3 الخاصة بالعميل.

1. نسّق نقطة استرجاع لقاعدة البيانات ونسخ كائنات S3 المشفّرة. احفظ سجلات إلغاء أكواد الطوارئ وتغييرها خارج النسخة المسترجعة أو استعد أحدث تغييراتها عبر PostgreSQL PITR.
2. أثناء استرجاع قاعدة أقدم، اضبط `EMERGENCY_PUBLIC_ENABLED=false`. استرجع في بيئة معزولة وتحقّق من دورَي التطبيق والعامل وصحة الصور بمقارنة البصمات.
3. أعِد تطبيق إلغاءات الأكواد وتحديثات الملخصات اللاحقة لنقطة الاسترجاع قبل تفعيل الصفحة العامة. لو تعذّر التحقق من حالة الأكواد القديمة، نفّذ إبطالها من حساب إدارة القاعدة في معاملة موثّقة `UPDATE "EmergencyProfile" SET "tokenHash" = NULL, "tokenEncrypted" = NULL WHERE "tokenHash" IS NOT NULL`، ونسّق إصدار بطاقات جديدة.

## تنفيذ طلبات حذف البيانات

1. افتح طلب `DELETION` في طابور الدعم، وتحقق من صاحب الحساب ونطاق طلبه عبر القناة المعتمدة لدى العميل. وثّق في سجل تشغيل مقيّد معرّف الطلب والحساب، والقرار، وما يجب الاحتفاظ به ومدته. بعد المراجعة، انقل الطلب إلى `IN_PROGRESS` من حساب مشغّل بتحقق حديث بخطوتين. تغييرات الحالة تسجّل معرّف الطلب والمشغّل والوقت في سجل التدقيق.
2. لو الطلب يخص الحساب كله، افحص روابطه كمسؤول أو مقدّم طلب تسجيل شركة قبل تعطيله، واتفق على نقل المسؤولية من غير المساس بسجلات الأعضاء الآخرين. عطّل الحساب من إدارة المنصة، وأنهِ جلساته في مزوّد الهوية. في نافذة التنفيذ أوقف الكتابات المتزامنة وانتظر انتهاء الطلبات والمهام التي تخص البيانات المعنية، ثم حدّد صفوف الملف ومفاتيح الصور بالمعرّفات الدقيقة. لو الحذف يشمل الحساب أو بيانات ظهرت في بطاقة الطوارئ، ألغِ رابط صاحب الملف. اضبط `tokenHash` و`tokenEncrypted` إلى `NULL` في صف `EmergencyProfile` المعني فقط باستخدام `patientId` المتحقق منه من حساب الصيانة. تحقّق من الإلغاء من غير تسجيل التوكن.
3. استخدم صلاحيات صيانة مقيّدة لتنفيذ قرار الحذف. احذف أو نقّح الصفوف المحددة للملخص والبنود والمتابعات والمستندات حسب النطاق المعتمد، مع إزالة البنود المرتبطة بمستند قبل حذفه. لو القرار يشمل حذف سجل `User`، سوّ تبعيات `PatientProfile` و`Membership` و`Company.requesterId` و`SupportRequest` وفق سياسة العميل. افحص كذلك الدعوات المرتبطة بالبريد وسجل التدقيق وحساب مزوّد الهوية كلًا على حدة. سجّل معرّفات الخطوات التي نجحت والتي تحتاج إعادة محاولة.
4. امسح نسخ ملفات الصور المشمولة من التخزين وفق سياسة الاحتفاظ. في S3 المفعّل عليه versioning، تحقّق من `VersionId` لكل نسخة مطلوبة، لأن حذف الكائن العادي يخفيه بعلامة حذف وتظل النسخ القديمة موجودة. عالج النسخ المكررة أو النسخ المحتفظ بها لدى مزوّد الاستخراج لو كانت موجودة. سجّل إجراءات منع عودة البيانات بعد الاسترجاع في سجل مقيّد مستقل عن النسخة الاحتياطية، وطبّقها قبل إعادة فتح بوابة مسترجعة. [حذف نسخ الكائن من S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)
5. تحقق من اختفاء البيانات المطلوبة من القاعدة والتخزين ومن رفض الرابط القديم، وسجّل وقت التنفيذ والنتيجة وما تبقّى للاحتفاظ المصرّح به من غير نص الطلب أو بيانات طبية أو توكنات. أغلق التذكرة كـ`RESOLVED` بعد تحقق النتيجة وإبلاغ صاحب الطلب. لو التذكرة نفسها مشمولة بالحذف، احفظ مرجع نتيجة التنفيذ المسموح به قبل حذفها. اختبر الإجراء بطلب مُصطنع قبل استقبال طلبات حذف حقيقية.

## حدود الوصول أثناء المراجعة الأمنية

| مسار البيانات | المراجعة |
| --- | --- |
| المتصفح والموبايل إلى الـAPI | تحقّق من فصل عميل الهوية، ومراجعة البريد والجمهور وMFA، ورفض الطلبات من أصل ويب آخر. اختبر تعطيل حساب بجلسة مفتوحة. |
| الـAPI إلى قاعدة البيانات | اختر حسابين في نفس الشركة وحسابًا في شركة أخرى. اختبر قراءة السجل والمرفقات ومراجعة المستندات بتبديل المعرّفات. تأكد من أن عزل الصفوف مستمر بعد إعادة استخدام اتصال قاعدة البيانات. |
| الـAPI والعامل إلى التخزين والمزوّد | تأكد من فحص الصورة وإعادة ترميزها، ومن رفض الاستبدال، ومن أن العامل يقرأ المرفقات المصرح له بها ويكتب المسودة فقط. جرّب عملية تحميل وفشل وإعادة محاولة. |
| بطاقة الطوارئ إلى الزائر | افحص الحد الأدنى من الحقول، وتأكيد الموافقة، وخلو سجلات الوكيل من الرمز، وإبطال البطاقة بعد التبديل أو سحب الموافقة. افحص إعادة الإبطال بعد استعادة قاعدة بيانات سابقة. |

## قبول العميل قبل البيانات الحقيقية

| الاختبار | دليل القبول |
| --- | --- |
| العضويات والملفات | تشغيل `npm test` على PostgreSQL مخصص للاختبار بحسابين لشركتين. حساب شركة أو عامل OCR لا يقدر يقرأ ملف فرد آخر. |
| الويب والموبايل | شغّل سيناريو فرد ومدير شركة من تسجيل الدخول إلى الدعوة والرفع والمراجعة. جرّب Android وiOS على أجهزة فعلية، بما فيها رفض إذن الكاميرا وانقطاع الإنترنت. |
| جودة الاستخراج | اعتمد نتائج عينات مُصطنعة عربي وإنجليزي، تشمل الخط اليدوي والوحدات والقيم العشرية. إذا كان مزوّد فعليًا، قِس الدقة والزمن والتكلفة قبل تشغيله على ملفات العملاء. |
| الطوارئ | اختبار التكامل يتحقق من ثبات رابط الطباعة عند تحديث الملخص، ومن خصوصية رد الصفحة والإلغاء. في بيئة القبول، اطبع بطاقة مُصطنعة وامسحها بكاميرا Android وiPhone، وطابق الملخص بالاختيار، ثم جرّب الورقة القديمة بعد استبدال الرابط أو إلغائه. تأكد من خلو سجلات الخادم من التوكن. |
| الدعم والبيانات | نفّذ طلب حذف مُصطنع وفق الإجراء أعلاه، وراجع حالة الطلب وسجل التدقيق وغياب البيانات بعد استعادة نسخة تجريبية. |
| التشغيل والأمان | نفّذ استعادة PostgreSQL والصور وتجربة إخطار الدعم. افحص الاعتمادات والكود، وخلّي مختص أمان يراجع staging ببيانات مُصطنعة، وأغلق النتائج High وCritical قبل بيانات الإنتاج. |
| تسليم العميل | اعتماد حقول الملخص طبيًا وسياسة الخصوصية، ومالك النطاق والدعم والاستضافة، وطريقة تسليم النسخ الموقّعة للموبايل. |
## Firebase notifications

Create a dedicated Firebase project and register Android package `com.medicalportal.medical_portal`. Download `google-services.json` into `apps/mobile/android/app/`; the file is excluded from Git. Generate a dedicated service account with Firebase Cloud Messaging send permissions and store its JSON as a single-line `FIREBASE_SERVICE_ACCOUNT_JSON` secret in `infra/ec2/env/notifications.env` on the server. Never include this credential in client builds or GitHub source.

Build Flutter with the public Firebase project configuration using `--dart-define=FIREBASE_PROJECT_ID=...`, `--dart-define=FIREBASE_APP_ID=...`, `--dart-define=FIREBASE_API_KEY=...` and `--dart-define=FIREBASE_SENDER_ID=...` alongside the existing portal and OIDC defines. Use the matching platform app ID. For iOS add `FIREBASE_IOS_BUNDLE_ID`, download the matching `GoogleService-Info.plist`, configure signing and Push Notifications in Xcode, and upload the APNs `.p8` key, Key ID and Team ID to Firebase. APNs credentials and signing require an Apple Developer account. Background data-only delivery on iOS is best effort. [Firebase Flutter setup](https://firebase.google.com/docs/cloud-messaging/flutter/get-started)

Web push activation requires the stable HTTPS deployment domain and a Firebase web application with a VAPID key. The current IP preview keeps web push disabled; its authenticated inbox and preferences can be used without push.

The production process is `meditrust-notifications.service`, supervised by systemd. Place the production checkout at `/opt/meditrust` or adjust `WorkingDirectory`, provision the protected environment file from `infra/ec2/env/notifications.env.example`, deploy the migration and image through the existing release process, then install the unit in `/etc/systemd/system/` and run `systemctl daemon-reload` and `systemctl enable --now meditrust-notifications`. Restart this service after an image update. The dedicated Compose service has no independent restart policy. PostgreSQL persists the outbox and delivery leases; the worker retries expired leases and purges notifications older than 90 days once daily. Actual FCM delivery can be retried after an ambiguous network failure. Clients deduplicate using the event ID. The `DeviceToken.token` column holds the Firebase Installation ID emitted by the current messaging SDK, and the sender addresses that ID directly.

Verify on an enrolled Android device using synthetic records: enable notifications, approve a document as its assigned doctor, tap the notification, confirm it opens the image, then sign out and confirm the installation is removed. Service account or APNs secrets must be supplied through the deployment secret store.
