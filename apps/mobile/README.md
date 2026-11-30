# ملفي على Android وiOS

تطبيق Flutter للأفراد. يدعم تسجيل الدخول عبر المتصفح، وقبول دعوة الشركة، وإضافة بنود للسجل، وتصوير المستندات أو اختيارها من المعرض، ومراجعة نتائج الاستخراج، ومشاركة بطاقة QR للطباعة أو إيقافها.

يدعم إنشاء حساب وتأكيد الإيميل من خلال Keycloak. يفتح استرجاع كلمة المرور في المتصفح. يظهر الدخول باستخدام Google للأفراد لما يتفعّل على بيئة الـAPI ويتضبط المزوّد في Keycloak.

## التشغيل

استخدم Flutter وDart المتوافقين مع `pubspec.lock`. سجّل عميل OIDC عام للموبايل مع Authorization Code وPKCE. سجّل عنوان الرجوع `com.medicalportal.mobile:/oauth2redirect` واضبط المزوّد بحيث يوثّق البريد ويصدر Access Token بجمهور الـAPI. اربط قيمة `PORTAL_MFA_ACR` بحالة MFA في المزوّد. اجعل `PORTAL_API_ORIGIN` و`PORTAL_OIDC_ISSUER` عنوانَي HTTPS يمكن للجهاز الوصول إليهما.

```powershell
flutter pub get
flutter run --dart-define=PORTAL_API_ORIGIN=https://portal.example.test --dart-define=PORTAL_OIDC_ISSUER=https://identity.example.test/realms/medical --dart-define=PORTAL_OIDC_CLIENT_ID=medical-portal-mobile --dart-define=PORTAL_MFA_ACR=medical-mfa
```

استخدم `flutter analyze` و`flutter test` لمراجعة الكود واختبار اتجاه العرض وقبول مشاركة الملخص. استخدم `flutter build apk --debug` لنسخة اختبار Android. بناء iOS يحتاج macOS وXcode. إعداد توقيع نسخ العميل وعناوينه يتم وقت التسليم حسب حسابَي Android وApple المستخدمين في التوزيع.

### تجربة الحسابات على Android عبر USB

شغّل البوابة وKeycloak وMailpit حسب [دليل الويب](../../README.md#الحسابات-ومزوّد-الهوية). مرّر المنافذ المحلية للتليفون باستخدام `adb reverse`، واستخدم نسخة Debug بحسابات مُصطنعة.

```powershell
adb reverse tcp:3000 tcp:3000
adb reverse tcp:8180 tcp:8180
adb reverse tcp:8025 tcp:8025
flutter build apk --debug --target-platform android-arm64 --dart-define=PORTAL_LOCAL_ACCOUNTS=true --dart-define=PORTAL_API_ORIGIN=http://127.0.0.1:3000 --dart-define=PORTAL_OIDC_ISSUER=http://127.0.0.1:8180/realms/medical --dart-define=PORTAL_OIDC_CLIENT_ID=medical-portal-mobile
adb install -r build/app/outputs/flutter-apk/app-debug.apk
```

افتح Mailpit من متصفح التليفون على `http://127.0.0.1:8025` أثناء الاتصال. نسخة التسليم تستخدم HTTPS للبوابة والهوية.

الصور وبيانات السجل تتحمّل عند الطلب. التوكن محفوظ في Keychain أو التخزين الآمن على Android، ويتحذف من الجهاز عند تسجيل الخروج. مشاركة بطاقة الطوارئ تنتج صورة للرمز، ويجب التعامل مع النسخة المشتركة أو المطبوعة كأي وسيط يتيح ملخص الطوارئ. إلغاء البطاقة يقفل الوصول من الخادم.

## معالجة المستندات

اختار طريقة معالجة كل صورة قبل الرفع. الإدخال اليدوي هو الاختيار الافتراضي. الطرق التي تظهر تعتمد على إعداد البوابة. الموديل المحلي على خادم البوابة يحتاج اتصالًا بالبوابة. OpenAI وClaude يحتاجان موافقة لإرسال الصورة المحددة، ومفاتيحهما محفوظة على الخادم. التطبيق يوقف الرفع إذا تعذّر عليه تحميل الطرق المتاحة من البوابة. راجع المسودة مع الصورة قبل اعتمادها في السجل.

## تجربة قراءة المستند على Android

تعمل التجربة على Android 8 أو أحدث بجهاز ARM64 وفي نسخة Debug فقط، باستخدام عينتي التحليل والروشتة المدمجتين. يقرأ ML Kit النص الإنجليزي المطبوع من الصورة، ويختار Qwen أرقام السطور، ويعرض التطبيق السطور من النص المقروء مباشرة. قارن المسودة بالصورة للتحقق من دقة القراءة. المسودة لا تُرسل إلى السيرفر ولا تدخل السجل أو بطاقة الطوارئ. تجربة Qwen تستخدم عينات مدمجة فقط لأن مكتبة التشغيل تكتب نص الطلب في سجل تصحيح Android.

يعالج ML Kit الصورة والنص على الجهاز. قد ترسل مكتبته إلى Google إحصاءات استخدام وأداء عند توفر اتصال. [خصوصية ML Kit](https://developers.google.com/ml-kit/terms#privacy)

```powershell
flutter build apk --debug --target-platform android-arm64 --dart-define=PORTAL_LOCAL_EXPERIMENT=true
adb install -r build/app/outputs/flutter-apk/app-debug.apk
adb shell mkdir -p /sdcard/Android/data/com.medicalportal.medical_portal/files
adb push 'C:\path\qwen3-1.7b-q4.gguf' /sdcard/Android/data/com.medicalportal.medical_portal/files/qwen3-1.7b-q4.gguf
adb shell chmod 644 /sdcard/Android/data/com.medicalportal.medical_portal/files/qwen3-1.7b-q4.gguf
```

استخدم ملف `Qwen3-1.7B Q4_K_M` بحجم `1282439584` بايت. الملف خارج APK وخارج Git. افتح «تجربة قراءة المستند على الجهاز» من الشاشة الرئيسية، ثم اختر عينة التحليل أو الروشتة. التجربة تعمل من غير حساب أو مفاتيح أو اتصال بالإنترنت بعد تجهيز الملف وتثبيت النسخة.
