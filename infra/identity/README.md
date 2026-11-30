# هوية mediTrust في الإنتاج

شغّل Keycloak بطريقة `start` على استضافة مخصصة للهوية مع PostgreSQL مدعوم. اضبط `KC_HOSTNAME` على عنوان HTTPS الكامل اللي يصل له الويب والموبايل، واضبط `KC_TLS_HOSTNAME_VERIFIER=DEFAULT` للتحقق من الشهادات عند الاتصال بالبريد. اقصر واجهة الإدارة ومسارات `/admin/` و`/realms/master/` على الشبكة الإدارية. عند استخدام reverse proxy، حدّد عناوينه في `KC_PROXY_TRUSTED_ADDRESSES` واضبطه حسب طريقة إنهاء TLS. [تشغيل Keycloak في الإنتاج](https://www.keycloak.org/server/configuration-production) · [إعداد الوكيل](https://www.keycloak.org/server/reverseproxy) · [الشهادات](https://www.keycloak.org/server/keycloak-truststore)

لتجربة Keycloak مُدار، Cloud-IAM Freemium يوفر realm واحدًا حتى 100 مستخدم. استخدم حسابات اختبار. في لوحة Keycloak، انسخ عنوان `issuer` من **Realm settings → General → OpenID Endpoint Configuration** واستخدم اسم الـrealm المخصص لك في إعداد الـAPI والموبايل. طبّق إعدادات العملاء وتدفق التحقق بخطوتين من قالب `medical-realm.json` على الـrealm المخصص، واضبط البريد حسب القسم المناسب تحت. [إعداد Cloud-IAM](https://documentation.cloud-iam.com/get-started/fastest-guide.html) · [حدود الخطة المجانية](https://documentation.cloud-iam.com/faq/plan.html)

## تجهيز الـrealm أول مرة

### تشغيل بحسابات تديرها الإدارة من غير مزوّد بريد

اضبط `IDENTITY_SMTP_PROVIDER=disabled` وقت توليد الـrealm وفي بيئة الـAPI، وسيب `WEB_OIDC_GOOGLE_ENABLED=false`. سجّل الدخول بالإيميل وكلمة المرور للحسابات اللي أنشأتها الإدارة وتحققت من ملكية بريدها. إنشاء الحسابات للعامة، وتأكيد البريد برسالة، واسترجاع كلمة المرور بالبريد يفضلوا مقفولين لحد ما يتوصل SMTP. خَلّي `SMTP_URL` و`SMTP_FROM` فاضيين لحد ما تجهّز إرسال دعوات الشركات.

من واجهة Keycloak الإدارية الخاصة، أنشئ الحساب بإيميل صاحبه واضبط **Email verified** بعد التحقق من ملكيته. عيّن كلمة مرور مؤقتة وسلّمها عبر قناة آمنة. حسابات الشركات والإدارة تستخدم التحقق بخطوتين زي المعتاد. [إدارة المستخدمين](https://www.keycloak.org/docs/26.8.2/server_admin/#assembly-managing-users_server_administration_guide)

نفّذ الخطوة 3 تحت بعد ضبط `WEB_ORIGIN` و`WEB_OIDC_CLIENT_SECRET` مع `IDENTITY_SMTP_PROVIDER=disabled`. عند تفعيل البريد لاحقًا على realm قائم، اضبط SMTP من **Realm settings → Email**، وفعّل التسجيل والاسترجاع من **Realm settings → Login**، وعدّل `IDENTITY_SMTP_PROVIDER` في الـAPI بعد التحقق من وصول البريد. استيراد التشغيل بيطبّق على realm جديد.

### Resend

أضف نطاق الإرسال في Resend وحقّق ملكيته بسجلات DNS. أنشئ مفتاح **Sending access** مقيّد للنطاق وخزّنه تحت `IDENTITY_SMTP_PASSWORD`. اضبط `IDENTITY_SMTP_PROVIDER=resend` و`IDENTITY_SMTP_FROM` على عنوان من النطاق الموثّق. المولّد يضبط المصادقة باسم `resend` وSSL/TLS على `smtp.resend.com:465`. في Keycloak مُدار أو realm موجود، استخدم نفس الإعدادات في **Realm settings → Email**. [إعداد SMTP في Resend](https://resend.com/changelog/smtp-service) · [توثيق نطاق الإرسال](https://resend.com/docs/dashboard/domains/introduction)

لدعوات الشركات، استخدم مفتاح إرسال مستقلًا في `SMTP_URL=smtps://resend:URL_ENCODED_API_KEY@smtp.resend.com:465` واضبط `SMTP_FROM` على عنوان من النطاق الموثّق. اختبر التأكيد والاسترجاع والدعوات بحسابات اختبار قبل التفعيل.

### SendGrid

وثّق عنوان المرسل في **Sender Authentication**. أنشئ مفتاح **Restricted Access** بصلاحية **Mail Send**، وخزّنه في بيئة مولّد الـrealm وKeycloak تحت اسم `IDENTITY_SMTP_PASSWORD`. عيّن `IDENTITY_SMTP_PROVIDER=sendgrid` و`IDENTITY_SMTP_FROM` للعنوان الموثّق. المولّد يختار `smtp.sendgrid.net` على المنفذ `587` مع STARTTLS والمستخدم `apikey`. لو الـrealm موجود، اضبط نفس القيم من **Realm settings → Email**. [إعداد SMTP في SendGrid](https://www.twilio.com/docs/sendgrid/for-developers/sending-email/integrating-with-the-smtp-api)

لدعوات الشركات، اضبط `SMTP_FROM` على نفس عنوان الإرسال الموثّق، و`SMTP_URL` على `smtps://apikey:URL_ENCODED_API_KEY@smtp.sendgrid.net:465` في بيئة الـAPI. استخدم مفتاحًا مستقلًا للدعوات بصلاحية **Mail Send**. بعد الربط اختبر رسالة التأكيد واسترجاع الباسورد ودعوة شركة على بريد اختبار تختاره.

### إعدادات إنشاء الـrealm

1. عيّن `WEB_ORIGIN` إلى أصل البوابة مثل `https://portal.example.com`، و`IDENTITY_SMTP_HOST` و`IDENTITY_SMTP_FROM` إلى خادم البريد والعنوان المعتمد من المزوّد. عيّن `IDENTITY_SMTP_TLS=implicit` لخادم TLS على 465 أو `IDENTITY_SMTP_TLS=starttls` لخادم STARTTLS على 587. استخدم `IDENTITY_SMTP_PORT` لو المزوّد حدد منفذ مختلف. [إرسال البريد من Keycloak](https://www.keycloak.org/docs/26.8.2/server_admin/#_email)
2. مرّر `IDENTITY_SMTP_USER` و`IDENTITY_SMTP_PASSWORD` و`WEB_OIDC_CLIENT_SECRET` من مخزن الأسرار إلى بيئة المولّد وخدمة Keycloak. استخدم سرًا عشوائيًا مستقلًا لعميل الويب، ومرّر نفس سر العميل إلى بيئة الـAPI. المولّد يكتب مراجع المتغيرات ويترك قيم الأسرار في بيئة التشغيل. لو بيانات المزوّد فيها أحرف يعالجها مستورد Keycloak كجزء من JSON أو كمرجع متغير، اضبطها من واجهة الإدارة بعد تجهيز الـrealm. [متغيرات استيراد Keycloak](https://www.keycloak.org/server/importExport#_using_environment_variables_within_the_realm_configuration_files)
3. شغّل الأمر من جذر المشروع واستخدم مسارًا جديدًا خارج المستودع. اركب الملف للقراءة باسم `medical-realm.json` داخل `/opt/keycloak/data/import` وتأكد إن مستخدم خدمة Keycloak يقدر يقرأه. ابدأ الاستيراد عند أول تشغيل باستخدام `--import-realm`. عند وجود realm قائم، راجع التغييرات وطبّقها على إعداداته بعد نسخه احتياطيًا. [استيراد Keycloak عند التشغيل](https://www.keycloak.org/server/importExport#_importing_a_realm_during_startup)

   ```bash
   node infra/identity/production-realm.mjs /secure/identity-import/medical-realm.json
   ```

## ربط البوابة والموبايل

- لتسجيل الدخول بحساب Google، سجّل عميل **Web application** في Google بعنوان التحويل `https://identity.example.com/realms/medical/broker/google/endpoint` على نطاق الهوية الفعلي. مرّر `IDENTITY_GOOGLE_CLIENT_ID` و`IDENTITY_GOOGLE_CLIENT_SECRET` للمولّد وKeycloak عند تجهيز realm جديد. للـrealm القائم أضف المزوّد بالاسم `google` من لوحة إدارة Keycloak. بعدها فعّل `WEB_OIDC_GOOGLE_ENABLED=true` في الـAPI واضبط عنوان الـissuer في بناء الموبايل. اختبر حساب Google جديد وحسابًا ببريد موجود للتحقق من ربط الحساب بإثبات ملكيته. [تسجيل عميل Google](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation) · [مزوّد Google في Keycloak](https://www.keycloak.org/docs/26.8.2/server_admin/#google)

- في الـAPI استخدم `OIDC_ISSUER=https://identity.example.com/realms/medical`، و`OIDC_JWKS_URL` من `jwks_uri` في مستند اكتشاف OIDC على نفس المزوّد. اضبط `OIDC_AUDIENCE=medical-portal-api` و`OIDC_MFA_ACR=medical-mfa` و`WEB_OIDC_CLIENT_ID=medical-portal-web` وسر عميل الويب من مخزن الأسرار. إعداد `SMTP_URL` و`SMTP_FROM` في الـAPI يشغّل رسائل الدعوات.
- في الموبايل استخدم نفس issuer والعميل العام `medical-portal-mobile`. عنوان الرجوع هو `com.medicalportal.mobile:/oauth2redirect`. تسجيل الويب يستخدم عنوان `/v1/auth/callback` على `WEB_ORIGIN`. العميلان يتطلبان PKCE S256. [ضبط عملاء OIDC](https://www.keycloak.org/docs/26.8.2/server_admin/#assembly-managing-clients_server_administration_guide)
- من إعدادات البريد في Keycloak، ابعت رسالة اختبار لبريد مخصص للاختبارات. اختبر التسجيل والتأكيد والاسترجاع، ودخول شركة مع OTP، وتسجيل دخول التطبيق على تليفون فعلي قبل استخدام سجلات مرضى.
