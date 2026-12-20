import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart'
    show TargetPlatform, defaultTargetPlatform, kDebugMode;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_appauth/flutter_appauth.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:image_picker/image_picker.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'local_document_experiment.dart';
import 'personal_record.dart';
import 'notifications.dart';

const apiOrigin = String.fromEnvironment('PORTAL_API_ORIGIN');
const oidcIssuer = String.fromEnvironment('PORTAL_OIDC_ISSUER');
const clientId = String.fromEnvironment('PORTAL_OIDC_CLIENT_ID');
const mfaAcr = String.fromEnvironment(
  'PORTAL_MFA_ACR',
  defaultValue: 'medical-mfa',
);
const redirect = 'com.medicalportal.mobile:/oauth2redirect';
const brandBlue = Color(0xff163569);
const brandBlueTint = Color(0xffbcd4fa);
const localAccounts =
    kDebugMode && bool.fromEnvironment('PORTAL_LOCAL_ACCOUNTS');

bool isTrustedPortalUrl(Uri uri) =>
    uri.host.isNotEmpty &&
    uri.userInfo.isEmpty &&
    (uri.scheme == 'https' ||
        (localAccounts && uri.scheme == 'http' && uri.host == '127.0.0.1'));

const kinds = {
  'CONDITION': 'حالة مرضية',
  'ALLERGY': 'حساسية',
  'MEDICATION': 'دواء',
  'LAB_RESULT': 'نتيجة تحليل',
};
const fields = {
  'dose': 'الجرعة',
  'strength': 'التركيز',
  'frequency': 'التكرار',
  'duration': 'المدة',
  'value': 'القيمة',
  'unit': 'الوحدة',
  'range': 'المدى المرجعي',
  'note': 'ملاحظات',
};
const statuses = {
  'QUEUED': 'بانتظار المعالجة',
  'PROCESSING': 'قيد القراءة',
  'REVIEW': 'جاهز للمراجعة',
  'APPROVED': 'معتمَد',
  'REJECTED': 'مرفوض',
  'FAILED': 'تعذّرت القراءة',
};

void main() => runApp(const MedicalPortal());

class MedicalPortal extends StatelessWidget {
  const MedicalPortal({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'ملفي',
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      useMaterial3: true,
      colorScheme: ColorScheme.fromSeed(seedColor: brandBlue)
          .copyWith(primary: brandBlue),
    ),
    builder: (_, child) =>
        Directionality(textDirection: TextDirection.rtl, child: child!),
    home: const Home(),
  );
}

class RequestError implements Exception {
  const RequestError(this.status, this.message);
  final int status;
  final String message;
}

enum SignInMethod { password, registration, google }

enum DocumentProcessing {
  manual('إدخال يدوي بعد الرفع'),
  local('موديل محلي على خادم البوابة'),
  openai('OpenAI'),
  claude('Claude');

  const DocumentProcessing(this.label);

  final String label;

  bool get external => this == openai || this == claude;
}

Set<DocumentProcessing> documentProcessingOptions(Object? data) {
  final providers = data is Map ? data['providers'] : null;
  if (providers is! List || !providers.contains('manual')) return const {};
  return {
    for (final mode in DocumentProcessing.values)
      if (providers.contains(mode.name)) mode,
  };
}

String? documentUploadPath({
  required String kind,
  required Set<DocumentProcessing> available,
  required DocumentProcessing mode,
  required bool externalConsent,
}) {
  if (!available.contains(mode) || (mode.external && !externalConsent)) {
    return null;
  }
  return Uri(
    path: '/me/documents',
    queryParameters: {
      'kind': kind,
      'provider': mode.name,
      if (mode.external) 'consent': '1',
    },
  ).toString();
}

class PortalApi {
  static const storage = FlutterSecureStorage();
  static const auth = FlutterAppAuth();
  String? token;
  final push = PushNotifications();

  Uri uri(String path) {
    final origin = Uri.tryParse(apiOrigin);
    if (origin == null || !isTrustedPortalUrl(origin)) {
      throw const RequestError(0, 'اضبط عنوان API آمن يبدأ بـ HTTPS.');
    }
    return origin.resolve('/v1$path');
  }

  Future<void> login({
    bool fresh = false,
    SignInMethod method = SignInMethod.password,
  }) async {
    uri('/health');
    final issuer = Uri.tryParse(oidcIssuer);
    if (issuer == null || !isTrustedPortalUrl(issuer) || clientId.isEmpty) {
      throw const RequestError(0, 'اضبط مزوّد الهوية ومعرّف تطبيق الموبايل.');
    }
    final response = await auth.authorizeAndExchangeCode(
      AuthorizationTokenRequest(
        clientId,
        redirect,
        issuer: oidcIssuer,
        allowInsecureConnections: localAccounts && issuer.scheme == 'http',
        scopes: const ['openid', 'email', 'profile'],
        promptValues: [
          if (method == SignInMethod.registration) 'create' else 'login',
        ],
        additionalParameters: {
          if (fresh) ...{'acr_values': mfaAcr, 'max_age': '0'},
          if (method == SignInMethod.google) 'kc_idp_hint': 'google',
        },
      ),
    );
    final access = response.accessToken;
    if (access == null || access.isEmpty) {
      throw const RequestError(401, 'تعذّر تسجيل الدخول.');
    }
    await storage.write(key: 'medical_access', value: access);
    token = access;
  }

  Future<void> restore() async =>
      token = await storage.read(key: 'medical_access');

  Future<void> logout() async {
    try {
      await push.unregister((id) async {
        await send('/me/devices/$id', method: 'DELETE');
      });
    } catch (_) {
      // Local sign-out remains available if the device is offline.
    } finally {
      token = null;
      await storage.delete(key: 'medical_access');
    }
  }

  Future<http.Response> send(
    String path, {
    Object? body,
    String type = 'application/json',
    String? method,
  }) async {
    final request = http.Request(
      method ?? (body == null ? 'GET' : 'POST'),
      uri(path),
    )..followRedirects = false;
    if (token case final access?) {
      request.headers['Authorization'] = 'Bearer $access';
    }
    if (body != null) {
      request.headers['Content-Type'] = type;
      request.bodyBytes = body is Uint8List
          ? body
          : utf8.encode(jsonEncode(body));
    }
    final client = http.Client();
    try {
      final response = await client
          .send(request)
          .then(http.Response.fromStream)
          .timeout(const Duration(seconds: 25));
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw RequestError(response.statusCode, switch (response.statusCode) {
          401 => 'انتهت الجلسة. سجّل الدخول مرة أخرى.',
          403 => 'الصلاحية غير متاحة أو تحتاج إعادة التحقق.',
          404 => 'العنصر غير متاح أو الدعوة غير صالحة.',
          409 => 'الحالة اتغيّرت. حدّث الصفحة وحاول مرة أخرى.',
          _ => 'تعذّر إتمام الطلب. راجع البيانات وحاول مرة أخرى.',
        });
      }
      return response;
    } finally {
      client.close();
    }
  }

  Future<dynamic> json(String path, {Object? body}) async =>
      jsonDecode(utf8.decode((await send(path, body: body)).bodyBytes));

  Future<Map<String, dynamic>> account() async {
    try {
      return await json('/me') as Map<String, dynamic>;
    } on RequestError catch (error) {
      if (error.status != 403) rethrow;
      await json('/individuals/register', body: {});
      return await json('/me') as Map<String, dynamic>;
    }
  }
}

const activityLabels = {
  'medical.entry.created': 'إضافة بند للسجل',
  'medical.entry.edited': 'تعديل بند',
  'medical.entry.archived': 'أرشفة بند',
  'medical.entry.restored': 'استعادة بند',
  'medical.timeline.exported': 'تنزيل السجل',
  'medical.document.created': 'رفع مستند',
  'medical.document.approved': 'اعتماد نتيجة المراجعة',
  'medical.document.rejected': 'رفض مسودة مستند',
  'medical.emergency.published': 'نشر بطاقة الطوارئ',
  'medical.emergency.rotated': 'استبدال بطاقة الطوارئ',
  'medical.emergency.revoked': 'إيقاف بطاقة الطوارئ',
  'medical.emergency.scanned': 'فتح ملخص الطوارئ عبر البطاقة',
  'medical.task.created': 'إضافة متابعة',
  'medical.task.completed': 'إكمال متابعة',
  'medical.task.reopened': 'إعادة فتح متابعة',
};

class Home extends StatefulWidget {
  const Home({super.key});
  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> {
  final api = PortalApi();
  final picker = ImagePicker();
  final qrKey = GlobalKey();
  final historySearch = TextEditingController();
  List<dynamic> entries = [], documents = [];
  List<dynamic> archivedEntries = [];
  List<dynamic> openTasks = [], completedTasks = [];
  Map<String, dynamic>? account, card;
  bool showCompleted = false;
  bool showArchived = false;
  bool showActivity = false;
  List<dynamic> activity = [];
  String timelineQuery = '', timelineKind = 'all', searchKind = 'all';
  Uint8List? pendingImage;
  String uploadKind = 'PRESCRIPTION';
  Set<DocumentProcessing> availableProcessing = const {};
  DocumentProcessing uploadProcessing = DocumentProcessing.manual;
  bool externalProcessingConsent = false;
  String? error, next, archivedNext;
  bool busy = false;
  int tab = 0;

  @override
  void initState() {
    super.initState();
    run(() async {
      await api.restore();
      if (api.token != null) await refresh();
      if (pushConfigured) {
        try {
          final initial = await api.push.initialize(
            (id) => run(() => openNotification(id)),
          );
          if (api.token != null) {
            await api.push.sync(registerDevice);
            if (initial != null) await openNotification(initial);
          }
        } catch (_) {
          if (mounted) {
            setState(
              () => error = 'تعذّر تفعيل الإشعارات. راجع إعداد Firebase.',
            );
          }
        }
      }
    });
  }

  @override
  void dispose() {
    api.push.dispose();
    historySearch.dispose();
    super.dispose();
  }

  Future<void> registerDevice(Map<String, String> device) async {
    if (api.token != null) await api.json('/me/devices', body: device);
  }

  Future<void> openNotification(String id) async {
    if (account == null || !mounted) return;
    final event = await api.json('/me/notifications/$id') as Map;
    final kind = event['type'];
    final resource = event['resourceId'];
    await api.json('/me/notifications/$id/read', body: {});
    if (!mounted) return;
    if (kind == 'document_approved' || kind == 'document_rejected') {
      final response = await api.send('/me/documents/$resource/image');
      if (!mounted) return;
      setState(() => tab = 1);
      await showDialog<void>(
        context: context,
        builder: (_) => Dialog(
          child: InteractiveViewer(child: Image.memory(response.bodyBytes)),
        ),
      );
    } else if (kind == 'appointment_reminder') {
      setState(() => tab = 4);
    } else if (kind == 'doctor_reply') {
      final messages = await api.json('/me/doctor-messages') as List;
      if (!mounted) return;
      await showDialog<void>(
        context: context,
        builder: (_) => AlertDialog(
          title: const Text('رد الطبيب'),
          content: SingleChildScrollView(
            child: Text(
              messages
                  .where((row) => row['id'] == resource)
                  .map((row) => row['message'])
                  .join('\n'),
            ),
          ),
        ),
      );
    } else if (kind == 'support_reply') {
      final messages = await api.json('/me/support/$resource/messages') as List;
      if (!mounted) return;
      await showDialog<void>(
        context: context,
        builder: (_) => AlertDialog(
          title: const Text('ردود الدعم'),
          content: SingleChildScrollView(
            child: Text(messages.map((row) => row['message']).join('\n')),
          ),
        ),
      );
    }
  }

  Future<void> notificationSettings() async {
    final preferences = await api.json('/me/notification-preferences') as List;
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (dialog) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('الإشعارات'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (pushConfigured)
                  FilledButton(
                    onPressed: () async {
                      try {
                        await api.push.enable(registerDevice);
                        if (dialog.mounted) Navigator.pop(dialog);
                      } catch (_) {
                        if (dialog.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(
                              content: Text('تعذّر تفعيل الإشعارات'),
                            ),
                          );
                        }
                      }
                    },
                    child: const Text('تفعيل الإشعارات على الجهاز'),
                  ),
                for (final preference in preferences)
                  SwitchListTile(
                    title: Text(notificationPreferenceTitles[preference['type']] ?? ''),
                    value: preference['enabled'] == true,
                    onChanged: (enabled) async {
                      try {
                        await api.json(
                          '/me/notification-preferences',
                          body: {
                            'type': preference['type'],
                            'enabled': enabled,
                          },
                        );
                        if (dialog.mounted) {
                          setDialogState(() => preference['enabled'] = enabled);
                        }
                      } catch (_) {
                        if (dialog.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('تعذّر حفظ التفضيل')),
                          );
                        }
                      }
                    },
                  ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog),
              child: const Text('إغلاق'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> notificationInbox() async {
    final rows = await api.json('/me/notifications') as List;
    if (!mounted) return;
    final id = await showDialog<String>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: const Text('الإشعارات'),
        content: rows.isEmpty
            ? const Text('لا توجد تحديثات حتى الآن.')
            : SizedBox(
                width: 360,
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    for (final row in rows)
                      ListTile(
                        title: Text(notificationTitles[row['type']] ?? 'تحديث'),
                        subtitle: Text(
                          row['readAt'] == null ? 'جديد' : 'تمت القراءة',
                        ),
                        onTap: () => Navigator.pop(dialog, row['id'] as String),
                      ),
                  ],
                ),
              ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog),
            child: const Text('إغلاق'),
          ),
        ],
      ),
    );
    if (id != null) await openNotification(id);
  }

  Future<void> refresh() async {
    final session = api.token;
    final current = await api.account();
    final result = await Future.wait([
      api.json(timelinePath()),
      api.json('/me/documents'),
      api.json('/me/emergency'),
      api.json('/me/tasks'),
      loadDocumentProcessingOptions(),
      if (showArchived) api.json(timelinePath(archived: true)),
    ]);
    if (!mounted || api.token != session) return;
    setState(() {
      account = current;
      entries = result[0]['items'] as List;
      next = result[0]['next'] as String?;
      documents = result[1] as List;
      card = result[2] as Map<String, dynamic>;
      openTasks = result[3]['open'] as List;
      completedTasks = result[3]['completed'] as List;
      availableProcessing = result[4] as Set<DocumentProcessing>;
      if (!availableProcessing.contains(uploadProcessing)) {
        uploadProcessing = DocumentProcessing.manual;
        externalProcessingConsent = false;
      }
      if (result.length > 5) {
        archivedEntries = result[5]['items'] as List;
        archivedNext = result[5]['next'] as String?;
      }
    });
  }

  Future<Set<DocumentProcessing>> loadDocumentProcessingOptions() async {
    try {
      return documentProcessingOptions(
        await api
            .json('/me/documents/processing-options')
            .timeout(const Duration(seconds: 5)),
      );
    } catch (_) {
      return const {};
    }
  }

  String? get currentUploadPath => documentUploadPath(
    kind: uploadKind,
    available: availableProcessing,
    mode: uploadProcessing,
    externalConsent: externalProcessingConsent,
  );

  void clear() {
    account = null;
    card = null;
    entries = [];
    archivedEntries = [];
    showArchived = false;
    showActivity = false;
    activity = [];
    historySearch.clear();
    timelineQuery = '';
    timelineKind = 'all';
    searchKind = 'all';
    archivedNext = null;
    documents = [];
    openTasks = [];
    completedTasks = [];
    showCompleted = false;
    PaintingBinding.instance.imageCache.clear();
    PaintingBinding.instance.imageCache.clearLiveImages();
    pendingImage = null;
    uploadKind = 'PRESCRIPTION';
    availableProcessing = const {};
    uploadProcessing = DocumentProcessing.manual;
    externalProcessingConsent = false;
    next = null;
    tab = 0;
  }

  Future<void> run(Future<void> Function() task) async {
    if (busy) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await task();
    } on FlutterAppAuthUserCancelledException {
      /* Closing the sign-in sheet leaves the current session unchanged. */
    } on RequestError catch (issue) {
      if (issue.status == 401) {
        await api.logout();
        if (mounted) setState(clear);
      }
      if (mounted) setState(() => error = issue.message);
    } catch (_) {
      if (mounted) {
        setState(
          () => error =
              'تعذّر إتمام العملية. راجع الاتصال والأذونات وحاول مرة أخرى.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> pick(ImageSource source) async {
    final file = await picker.pickImage(
      source: source,
      maxWidth: 2400,
      maxHeight: 2400,
      imageQuality: 90,
      requestFullMetadata: false,
    );
    if (file == null) return;
    if (await file.length() > 6 * 1024 * 1024) {
      throw const RequestError(400, 'الصورة أكبر من 6 ميجابايت.');
    }
    final bytes = await file.readAsBytes();
    if (mounted) {
      setState(() {
        pendingImage = bytes;
        externalProcessingConsent = false;
      });
    }
  }

  Future<void> upload() async {
    final bytes = pendingImage;
    final path = currentUploadPath;
    if (bytes == null || bytes.length < 8 || path == null) return;
    final isPng =
        bytes[0] == 137 && bytes[1] == 80 && bytes[2] == 78 && bytes[3] == 71;
    final isJpeg = bytes[0] == 255 && bytes[1] == 216;
    if (!isPng && !isJpeg) {
      throw const RequestError(400, 'اختَر صورة JPG أو PNG.');
    }
    await api.send(path, body: bytes, type: isPng ? 'image/png' : 'image/jpeg');
    if (mounted) {
      setState(() {
        pendingImage = null;
        uploadProcessing = DocumentProcessing.manual;
        externalProcessingConsent = false;
      });
    }
    await refresh();
  }

  Future<void> showEntry([Map? entry]) async {
    final result = await showDialog<List<Map<String, dynamic>>>(
      context: context,
      builder: (_) => EditEntries(
        kind: entry?['kind'] as String?,
        extracted: entry == null ? const [] : [entry],
        editing: entry != null,
      ),
    );
    if (result != null) {
      await run(() async {
        final row = result.single;
        await api.json(
          entry == null
              ? '/me/medical-entries'
              : '/me/medical-entries/${entry['id']}/edit',
          body: {
            ...row,
            if (entry != null) ...{
              'version': entry['version'],
              'details': {...entry['details'] as Map, ...row['details'] as Map},
            },
          },
        );
        await refresh();
      });
    }
  }

  String timelinePath({
    bool archived = false,
    String? after,
    String? q,
    String? kind,
  }) {
    final text = q ?? timelineQuery;
    final category = kind ?? timelineKind;
    final query = Uri(
      queryParameters: {
        if (archived) 'archived': '1',
        'after': ?after,
        if (text.isNotEmpty) 'q': text,
        if (category != 'all') 'kind': category,
      },
    ).query;
    return '/me/medical-entries?$query';
  }

  Future<void> loadTimeline({
    required bool archived,
    String? after,
    String? q,
    String? kind,
  }) async {
    final result = await api.json(
      timelinePath(archived: archived, after: after, q: q, kind: kind),
    );
    if (!mounted) return;
    final rows = result['items'] as List;
    setState(() {
      if (archived) {
        archivedEntries = after == null ? rows : [...archivedEntries, ...rows];
        archivedNext = result['next'] as String?;
      } else {
        entries = after == null ? rows : [...entries, ...rows];
        next = result['next'] as String?;
      }
      showArchived = archived;
      timelineQuery = q ?? timelineQuery;
      timelineKind = kind ?? timelineKind;
    });
  }

  Future<void> changeArchive(Map entry) async {
    final archived = entry['archivedAt'] == null;
    if (archived) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: const Text('أرشفة البند'),
          content: const Text(
            'لو البند منشور في بطاقة الطوارئ، الرابط الحالي هيتوقف.',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: const Text('رجوع'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, true),
              child: const Text('أرشفة'),
            ),
          ],
        ),
      );
      if (!mounted || confirmed != true) return;
    }
    await run(() async {
      await api.json(
        '/me/medical-entries/${entry['id']}/archive',
        body: {'version': entry['version'], 'archived': archived},
      );
      await refresh();
    });
  }

  Future<void> review(Map<String, dynamic> doc) async {
    final response = await api.send('/me/documents/${doc['id']}/image');
    if (!mounted) return;
    if (doc['status'] != 'REVIEW') {
      await showDialog<void>(
        context: context,
        builder: (_) => Dialog(
          child: InteractiveViewer(child: Image.memory(response.bodyBytes)),
        ),
      );
      return;
    }
    final result = await showDialog<List<Map<String, dynamic>>>(
      context: context,
      builder: (_) => EditEntries(
        kind: doc['kind'] == 'PRESCRIPTION' ? 'MEDICATION' : 'LAB_RESULT',
        image: response.bodyBytes,
        extracted: (doc['draft']?['rows'] as List?) ?? [],
      ),
    );
    if (result != null) {
      final action = result.isEmpty ? 'reject' : 'approve';
      await api.json(
        '/me/extractions/${doc['id']}/$action',
        body: {
          'version': doc['version'],
          if (result.isNotEmpty) 'rows': result,
        },
      );
      await refresh();
    }
  }

  Future<void> publish() async {
    Map<String, dynamic>? choices;
    await run(() async {
      choices = await emergencyChoices('', null);
    });
    if (!mounted || choices == null) return;
    final current = choices!;
    final selection = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => ChooseSummary(
        entries: current['items'] as List<dynamic>,
        next: current['next'] as String?,
        lookup: emergencyChoices,
        active: card?['active'] == true,
      ),
    );
    if (selection == null) return;
    await run(() async {
      await api.login(fresh: true);
      await api.json('/me/emergency', body: selection);
      await refresh();
    });
  }

  Future<Map<String, dynamic>> emergencyChoices(String q, String? after) async {
    final query = Uri(queryParameters: {'q': q, 'after': ?after}).query;
    return await api.json('/me/emergency/entries?$query')
        as Map<String, dynamic>;
  }

  Future<void> exportHistory(BuildContext anchor) async {
    final box = anchor.findRenderObject() as RenderBox?;
    final origin = box == null
        ? null
        : box.localToGlobal(Offset.zero) & box.size;
    await run(() async {
      await api.login(fresh: true);
      final history = await api.json('/me/medical-entries/export', body: {});
      if (!mounted) return;
      await SharePlus.instance.share(
        ShareParams(
          files: [
            XFile.fromData(
              Uint8List.fromList(utf8.encode(jsonEncode(history))),
              mimeType: 'application/json',
            ),
          ],
          fileNameOverrides: ['medical-history.json'],
          sharePositionOrigin: origin,
        ),
      );
    });
  }

  Future<void> openActivity() => run(() async {
    final rows = await api.json('/me/activity') as List<dynamic>;
    if (mounted) {
      setState(() {
        activity = rows;
        showActivity = true;
      });
    }
  });

  Future<void> shareCard(BuildContext anchor) async {
    final boundary =
        qrKey.currentContext?.findRenderObject() as RenderRepaintBoundary?;
    final box = anchor.findRenderObject() as RenderBox?;
    final origin = box == null
        ? null
        : box.localToGlobal(Offset.zero) & box.size;
    if (boundary == null) return;
    final image = await boundary.toImage(pixelRatio: 3);
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    image.dispose();
    if (data == null) return;
    await SharePlus.instance.share(
      ShareParams(
        files: [
          XFile.fromData(data.buffer.asUint8List(), mimeType: 'image/png'),
        ],
        fileNameOverrides: ['medical-emergency-card.png'],
        sharePositionOrigin: origin,
      ),
    );
  }

  Future<void> signIn(SignInMethod method) => run(() async {
    if (method == SignInMethod.google || method == SignInMethod.registration) {
      final options = await api
          .json('/auth/options')
          .timeout(const Duration(seconds: 8));
      if (method == SignInMethod.google &&
          (options is! Map || options['google'] != true)) {
        throw const RequestError(
          503,
          'الدخول بحساب Google لسه محتاج تفعيل على البوابة. ملف الجهاز متاح.',
        );
      }
      if (method == SignInMethod.registration &&
          options is Map &&
          options['selfService'] == false) {
        throw const RequestError(503, 'تواصل مع الإدارة لإنشاء حساب.');
      }
    }
    await api.login(method: method);
    await refresh();
    if (pushConfigured) await api.push.sync(registerDevice);
  });

  Future<void> openPortal(String path) => run(() async {
    final url = api.uri('/health').resolve(path);
    if (!await launchUrl(url, mode: LaunchMode.externalApplication)) {
      throw const RequestError(0, 'تعذّر فتح البوابة في المتصفح.');
    }
  });

  List<Widget> body() {
    if (account == null) {
      return [
        SignInView(
          onIndividual: busy ? null : () => signIn(SignInMethod.password),
          onRegister: busy ? null : () => signIn(SignInMethod.registration),
          onRecover: busy ? null : () => openPortal('/v1/auth/recover'),
          onGoogle: busy ? null : () => signIn(SignInMethod.google),
          onCompany: busy ? null : () => openPortal('/login?mode=company'),
        ),
      ];
    }
    if (showActivity) {
      return [
        Text('سجل النشاط', style: Theme.of(context).textTheme.headlineMedium),
        if (activity.isEmpty) const Text('مفيش نشاط مسجّل لحد دلوقتي.'),
        for (final item in activity)
          ListTile(
            title: Text(activityLabels[item['action']] ?? 'نشاط مسجّل'),
            subtitle: Text(
              DateTime.parse(item['createdAt'] as String)
                  .toLocal()
                  .toString()
                  .substring(0, 16),
            ),
          ),
      ];
    }
    switch (tab) {
      case 1:
        return [
          const Text('رفع روشتة أو تحليل'),
          DropdownButtonFormField<String>(
            initialValue: uploadKind,
            items: const [
              DropdownMenuItem(value: 'PRESCRIPTION', child: Text('روشتة')),
              DropdownMenuItem(value: 'LAB_REPORT', child: Text('تحليل')),
            ],
            onChanged: busy
                ? null
                : (value) => setState(() {
                    uploadKind = value!;
                    externalProcessingConsent = false;
                  }),
          ),
          if (availableProcessing.isEmpty) ...[
            const Text('رفع المستند متوقف لحد ما البوابة تأكّد طرق المعالجة.'),
            TextButton(
              onPressed: busy ? null : () => run(refresh),
              child: const Text('أعد تحميل طرق المعالجة'),
            ),
          ] else ...[
            DropdownButtonFormField<DocumentProcessing>(
              key: ValueKey(uploadProcessing),
              initialValue: uploadProcessing,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'طريقة المعالجة'),
              items: [
                for (final mode in availableProcessing)
                  DropdownMenuItem(value: mode, child: Text(mode.label)),
              ],
              onChanged: busy
                  ? null
                  : (mode) => setState(() {
                      uploadProcessing = mode!;
                      externalProcessingConsent = false;
                    }),
            ),
            if (uploadProcessing == DocumentProcessing.local)
              const Text(
                'الصورة تتعالج على خادم البوابة من غير إرسالها لمزوّد خارجي. '
                'الرفع يحتاج اتصال بالبوابة.',
              ),
            if (uploadProcessing.external)
              CheckboxListTile(
                value: externalProcessingConsent,
                onChanged: busy || pendingImage == null
                    ? null
                    : (checked) => setState(
                        () => externalProcessingConsent = checked ?? false,
                      ),
                title: Text(
                  'أوافق على إرسال الصورة دي إلى ${uploadProcessing.label} لقراءتها.',
                ),
                contentPadding: EdgeInsets.zero,
              ),
          ],
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => run(() => pick(ImageSource.camera)),
                child: const Text('الكاميرا'),
              ),
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => run(() => pick(ImageSource.gallery)),
                child: const Text('المعرض'),
              ),
              FilledButton(
                onPressed:
                    busy || pendingImage == null || currentUploadPath == null
                    ? null
                    : () => run(upload),
                child: const Text('رفع الصورة'),
              ),
            ],
          ),
          if (pendingImage != null)
            Image.memory(pendingImage!, height: 120, fit: BoxFit.contain),
          for (final item in documents)
            Card(
              child: ListTile(
                title: Text(item['kind'] == 'PRESCRIPTION' ? 'روشتة' : 'تحليل'),
                subtitle: Text(statuses[item['status']] ?? '—'),
                onTap: busy
                    ? null
                    : () => run(
                        () => review(Map<String, dynamic>.from(item as Map)),
                      ),
              ),
            ),
          OutlinedButton(
            onPressed: busy ? null : () => run(refresh),
            child: const Text('تحديث حالة المستندات'),
          ),
        ];
      case 2:
        final url = card?['url'] as String?;
        return [
          const Text(
            'أي شخص معاه نسخة من البطاقة يقدر يفتح الملخص اللي اخترته.',
          ),
          if (url != null) ...[
            Center(
              child: RepaintBoundary(
                key: qrKey,
                child: ColoredBox(
                  color: Colors.white,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Padding(
                        padding: EdgeInsets.all(8),
                        child: Text(
                          'ملفي · بطاقة طوارئ',
                          style: TextStyle(color: Colors.black),
                        ),
                      ),
                      QrImageView(
                        data: url,
                        size: 230,
                        backgroundColor: Colors.white,
                        padding: const EdgeInsets.all(20),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            Builder(
              builder: (anchor) => OutlinedButton(
                onPressed: busy ? null : () => run(() => shareCard(anchor)),
                child: const Text('مشاركة البطاقة للطباعة'),
              ),
            ),
            OutlinedButton(
              onPressed: busy
                  ? null
                  : () async {
                      final confirmed = await showDialog<bool>(
                        context: context,
                        builder: (dialog) => AlertDialog(
                          title: const Text('إيقاف المشاركة؟'),
                          content: const Text(
                            'النسخ المطبوعة من الكود الحالي هتتوقف.',
                          ),
                          actions: [
                            TextButton(
                              onPressed: () => Navigator.pop(dialog, false),
                              child: const Text('رجوع'),
                            ),
                            FilledButton(
                              onPressed: () => Navigator.pop(dialog, true),
                              child: const Text('إيقاف'),
                            ),
                          ],
                        ),
                      );
                      if (confirmed == true) {
                        await run(() async {
                          await api.json('/me/emergency/revoke', body: {});
                          await refresh();
                        });
                      }
                    },
              child: const Text('إيقاف المشاركة'),
            ),
          ],
          FilledButton(
            onPressed: busy ? null : publish,
            child: Text(
              url == null ? 'اختيار ملخص الطوارئ' : 'تعديل أو استبدال البطاقة',
            ),
          ),
        ];
      case 3:
        return [
          Text(
            account!['membership'] == null
                ? 'تقدر تنضم لشركة باستخدام كود الدعوة.'
                : 'عضوية نشطة في ${account!['membership']['company']?['portalLabel'] ?? account!['membership']['company']?['name'] ?? 'شركتك'}.',
          ),
          if (account!['membership'] != null)
            OutlinedButton.icon(
              onPressed: () => setState(() => tab = 2),
              icon: const Icon(Icons.qr_code),
              label: const Text('بطاقتي · QR'),
            ),
          FilledButton(
            onPressed: busy
                ? null
                : () async {
                    final code = await showDialog<String>(
                      context: context,
                      builder: (_) => const InvitationDialog(),
                    );
                    if (code != null) {
                      await run(() async {
                        await api.json(
                          '/invitations/accept',
                          body: {'token': code},
                        );
                        await refresh();
                      });
                    }
                  },
            child: const Text('قبول دعوة'),
          ),
        ];
      default:
        if (tab == 4) return taskBody();
        final timeline = showArchived ? archivedEntries : entries;
        final cursor = showArchived ? archivedNext : next;
        return [
          Text('ملفك الطبي', style: Theme.of(context).textTheme.headlineMedium),
          Wrap(
            spacing: 8,
            children: [
              ActionChip(
                label: Text('المستندات · ${documents.length}'),
                onPressed: () => setState(() => tab = 1),
              ),
              ActionChip(
                label: Text('المتابعات · ${openTasks.length}'),
                onPressed: () => setState(() => tab = 4),
              ),
            ],
          ),
          SegmentedButton<bool>(
            segments: const [
              ButtonSegment(value: false, label: Text('السجل الحالي')),
              ButtonSegment(value: true, label: Text('الأرشيف')),
            ],
            selected: {showArchived},
            onSelectionChanged: busy
                ? null
                : (value) => run(() => loadTimeline(archived: value.single)),
          ),
          TextField(
            controller: historySearch,
            maxLength: 120,
            textInputAction: TextInputAction.search,
            onSubmitted: busy
                ? null
                : (value) => run(
                    () => loadTimeline(
                      archived: showArchived,
                      q: value.trim(),
                      kind: searchKind,
                    ),
                  ),
            decoration: const InputDecoration(labelText: 'ابحث في السجل الطبي'),
          ),
          DropdownButtonFormField<String>(
            initialValue: searchKind,
            decoration: const InputDecoration(labelText: 'نوع البند'),
            items: [
              const DropdownMenuItem(value: 'all', child: Text('كل الأنواع')),
              for (final entry in kinds.entries)
                DropdownMenuItem(value: entry.key, child: Text(entry.value)),
            ],
            onChanged: busy
                ? null
                : (value) => setState(() => searchKind = value!),
          ),
          OutlinedButton(
            onPressed: busy
                ? null
                : () => run(
                    () => loadTimeline(
                      archived: showArchived,
                      q: historySearch.text.trim(),
                      kind: searchKind,
                    ),
                  ),
            child: const Text('بحث'),
          ),
          Builder(
            builder: (anchor) => TextButton(
              onPressed: busy ? null : () => exportHistory(anchor),
              child: const Text('تنزيل السجل الصحي'),
            ),
          ),
          if (!showArchived)
            FilledButton(
              onPressed: busy ? null : showEntry,
              child: const Text('إضافة للسجل'),
            ),
          if (timeline.isEmpty)
            Text(
              showArchived ? 'الأرشيف فاضي.' : 'لسه ما أضفتش أي بنود للسجل.',
            ),
          for (final item in timeline)
            Card(
              child: ListTile(
                title: Text(item['title'] as String),
                subtitle: Text(
                  [
                    kinds[item['kind']],
                    (item['occurredOn'] ?? item['createdAt'])
                        .toString()
                        .split('T')
                        .first,
                    for (final field in (item['details'] as Map).entries)
                      if (field.value != null)
                        '${fields[field.key]} ${field.value}',
                  ].whereType<String>().join(' · '),
                ),
                trailing: PopupMenuButton<String>(
                  enabled: !busy,
                  onSelected: (action) => action == 'edit'
                      ? showEntry(item as Map)
                      : changeArchive(item as Map),
                  itemBuilder: (_) => [
                    if (!showArchived)
                      const PopupMenuItem(value: 'edit', child: Text('تعديل')),
                    PopupMenuItem(
                      value: 'archive',
                      child: Text(showArchived ? 'استعادة' : 'أرشفة'),
                    ),
                  ],
                ),
              ),
            ),
          if (cursor != null)
            OutlinedButton(
              onPressed: busy
                  ? null
                  : () => run(
                      () => loadTimeline(archived: showArchived, after: cursor),
                    ),
              child: const Text('عرض المزيد'),
            ),
        ];
    }
  }

  List<Widget> taskBody() {
    final rows = showCompleted ? completedTasks : openTasks;
    return [
      Text(
        'المواعيد والمتابعات',
        style: Theme.of(context).textTheme.headlineMedium,
      ),
      FilledButton(
        onPressed: busy ? null : addTask,
        child: const Text('إضافة متابعة'),
      ),
      SegmentedButton<bool>(
        segments: const [
          ButtonSegment(value: false, label: Text('مفتوحة')),
          ButtonSegment(value: true, label: Text('مكتملة')),
        ],
        selected: {showCompleted},
        onSelectionChanged: (value) =>
            setState(() => showCompleted = value.single),
      ),
      if (rows.isEmpty) const Text('مفيش متابعات في الحالة دي.'),
      for (final task in rows)
        Card(
          child: ListTile(
            title: Text(task['title'] as String),
            subtitle: Text(
              DateTime.parse(task['dueAt'] as String)
                  .toLocal()
                  .toString()
                  .substring(0, 16),
            ),
            trailing: TextButton(
              onPressed: busy
                  ? null
                  : () => run(() async {
                      await api.json(
                        '/me/tasks/${task['id']}/state',
                        body: {'completed': task['completedAt'] == null},
                      );
                      await refresh();
                    }),
              child: Text(task['completedAt'] == null ? 'تمت' : 'إعادة الفتح'),
            ),
          ),
        ),
    ];
  }

  Future<void> addTask() async {
    final task = await showDialog<Map<String, String>>(
      context: context,
      builder: (_) => const AddTaskDialog(),
    );
    if (task != null) {
      await run(() async {
        await api.json('/me/tasks', body: task);
        await refresh();
      });
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: account == null
        ? null
        : AppBar(
            title: Text(account?['name'] as String? ?? 'ملفي'),
            actions: [
              PopupMenuButton<String>(
                tooltip: 'الحساب والدعم',
                enabled: !busy,
                onSelected: (page) {
                  if (page == 'notifications') {
                    run(notificationInbox);
                  } else if (page == 'notification-settings') {
                    run(notificationSettings);
                  } else if (page == 'activity') {
                    openActivity();
                  } else if (page == 'account') {
                    openPortal('/login?page=account');
                  } else {
                    openPortal('/$page');
                  }
                },
                itemBuilder: (_) => const [
                  PopupMenuItem(
                    value: 'notifications',
                    child: Text('الإشعارات'),
                  ),
                  PopupMenuItem(
                    value: 'notification-settings',
                    child: Text('تفضيلات الإشعارات'),
                  ),
                  PopupMenuItem(value: 'activity', child: Text('سجل النشاط')),
                  PopupMenuItem(value: 'account', child: Text('حسابي والأمان')),
                  PopupMenuItem(value: 'support', child: Text('الدعم')),
                  PopupMenuItem(value: 'privacy', child: Text('الخصوصية')),
                ],
              ),
              if (account != null)
                IconButton(
                  tooltip: 'تسجيل الخروج',
                  onPressed: busy
                      ? null
                      : () => run(() async {
                          await api.logout();
                          if (mounted) setState(clear);
                        }),
                  icon: const Icon(Icons.logout),
                ),
            ],
          ),
    bottomNavigationBar: account == null
        ? null
        : NavigationBar(
            selectedIndex: tab,
            onDestinationSelected: (index) => setState(() {
              tab = index;
              showActivity = false;
            }),
            destinations: const [
              NavigationDestination(
                icon: Icon(Icons.medical_information_outlined),
                label: 'السجل',
              ),
              NavigationDestination(
                icon: Icon(Icons.description_outlined),
                label: 'المستندات',
              ),
              NavigationDestination(
                icon: Icon(Icons.qr_code),
                label: 'الطوارئ',
              ),
              NavigationDestination(
                icon: Icon(Icons.apartment),
                label: 'العضوية',
              ),
              NavigationDestination(
                icon: Icon(Icons.event_note_outlined),
                label: 'المتابعات',
              ),
            ],
          ),
    body: SafeArea(
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (defaultTargetPlatform == TargetPlatform.android)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: FilledButton.tonalIcon(
                onPressed: () => Navigator.of(context).push<void>(
                  MaterialPageRoute(builder: (_) => const PersonalRecord()),
                ),
                icon: const Icon(Icons.folder_special_outlined),
                label: const Text('ملفي الصحي على الجهاز'),
              ),
            ),
          if (busy) const LinearProgressIndicator(),
          if (error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          ...body().map(
            (item) => Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: item,
            ),
          ),
          if (kDebugMode &&
              const bool.fromEnvironment('PORTAL_LOCAL_EXPERIMENT') &&
              defaultTargetPlatform == TargetPlatform.android)
            OutlinedButton.icon(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => const LocalDocumentExperiment(),
                ),
              ),
              icon: const Icon(Icons.document_scanner_outlined),
              label: const Text('تجربة قراءة المستند على الجهاز'),
            ),
        ],
      ),
    ),
  );
}

class SignInView extends StatelessWidget {
  const SignInView({
    super.key,
    required this.onIndividual,
    required this.onRegister,
    required this.onRecover,
    required this.onGoogle,
    required this.onCompany,
  });

  final VoidCallback? onIndividual;
  final VoidCallback? onRegister;
  final VoidCallback? onRecover;
  final VoidCallback? onGoogle;
  final VoidCallback? onCompany;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 500),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Container(
              padding: const EdgeInsets.all(24),
              decoration: BoxDecoration(
                color: brandBlue,
                borderRadius: BorderRadius.circular(24),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Icon(
                    Icons.health_and_safety_outlined,
                    color: brandBlueTint,
                    size: 38,
                  ),
                  const SizedBox(height: 16),
                  Text(
                    'ملفي',
                    style: theme.textTheme.labelLarge?.copyWith(
                      color: brandBlueTint,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    'ملفك الطبي في مكان واحد',
                    style: theme.textTheme.headlineMedium?.copyWith(
                      color: Colors.white,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 24),
            Text('تسجيل الدخول', style: theme.textTheme.titleLarge),
            const SizedBox(height: 8),
            const Text('افتح سجلك الصحي، مستنداتك وبطاقة الطوارئ.'),
            const SizedBox(height: 12),
            FilledButton.icon(
              onPressed: onIndividual,
              icon: const Icon(Icons.person_outline),
              label: const Text('دخول الأفراد'),
            ),
            OutlinedButton(
              onPressed: onGoogle,
              child: const Text('الدخول باستخدام Google'),
            ),
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              children: [
                TextButton(
                  onPressed: onRegister,
                  child: const Text('إنشاء حساب'),
                ),
                TextButton(
                  onPressed: onRecover,
                  child: const Text('نسيت كلمة المرور؟'),
                ),
              ],
            ),
            const SizedBox(height: 20),
            const Text('إدارة العضويات والدعوات من بوابة الشركات.'),
            const SizedBox(height: 8),
            OutlinedButton.icon(
              onPressed: onCompany,
              icon: const Icon(Icons.open_in_new),
              label: const Text('دخول الشركات في المتصفح'),
            ),
          ],
        ),
      ),
    );
  }
}

class AddTaskDialog extends StatefulWidget {
  const AddTaskDialog({super.key});
  @override
  State<AddTaskDialog> createState() => _AddTaskDialogState();
}

class _AddTaskDialogState extends State<AddTaskDialog> {
  final title = TextEditingController();
  String kind = 'APPOINTMENT';
  DateTime? due;
  @override
  void dispose() {
    title.dispose();
    super.dispose();
  }

  Future<void> chooseDate() async {
    final today = DateTime.now();
    final date = await showDatePicker(
      context: context,
      firstDate: DateTime(today.year, today.month, today.day),
      lastDate: DateTime(today.year + 10),
      initialDate: today,
    );
    if (date == null || !mounted) return;
    final time = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.now(),
    );
    if (time == null || !mounted) return;
    setState(
      () => due = DateTime(
        date.year,
        date.month,
        date.day,
        time.hour,
        time.minute,
      ),
    );
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('إضافة متابعة'),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        DropdownButtonFormField<String>(
          initialValue: kind,
          items: const [
            DropdownMenuItem(value: 'APPOINTMENT', child: Text('موعد')),
            DropdownMenuItem(value: 'FOLLOW_UP', child: Text('متابعة')),
            DropdownMenuItem(value: 'DOCUMENT', child: Text('مستند مطلوب')),
            DropdownMenuItem(value: 'OTHER', child: Text('مهمة شخصية')),
          ],
          onChanged: (value) => setState(() => kind = value!),
        ),
        TextField(
          controller: title,
          maxLength: 180,
          decoration: const InputDecoration(labelText: 'عنوان المتابعة'),
          onChanged: (_) => setState(() {}),
        ),
        OutlinedButton(
          onPressed: chooseDate,
          child: Text(
            due?.toString().substring(0, 16) ?? 'اختيار اليوم والوقت',
          ),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('رجوع'),
      ),
      FilledButton(
        onPressed: due == null || title.text.trim().isEmpty
            ? null
            : () => Navigator.pop(context, {
                'kind': kind,
                'title': title.text.trim(),
                'dueAt': due!.toUtc().toIso8601String(),
              }),
        child: const Text('حفظ'),
      ),
    ],
  );
}

class EntryRow {
  EntryRow(Map initial)
    : title = TextEditingController(text: initial['title'] as String?),
      date = TextEditingController(
        text: (initial['occurredOn'] as String?)?.split('T').first,
      ),
      values = {
        for (final key in fields.keys)
          key: TextEditingController(text: initial['details']?[key] as String?),
      };
  final TextEditingController title;
  final TextEditingController date;
  final Map<String, TextEditingController> values;
  void dispose() {
    title.dispose();
    date.dispose();
    for (final input in values.values) {
      input.dispose();
    }
  }
}

class EditEntries extends StatefulWidget {
  const EditEntries({
    super.key,
    this.kind,
    this.image,
    this.extracted = const [],
    this.editing = false,
  });
  final String? kind;
  final Uint8List? image;
  final List<dynamic> extracted;
  final bool editing;
  @override
  State<EditEntries> createState() => _EditEntriesState();
}

class _EditEntriesState extends State<EditEntries> {
  final form = GlobalKey<FormState>();
  late String kind = widget.kind ?? 'CONDITION';
  late final rows = (widget.extracted.isEmpty ? [{}] : widget.extracted)
      .map((entry) => EntryRow(entry as Map))
      .toList();
  bool checked = false;
  List<String> get visibleFields => switch (kind) {
    'MEDICATION' => ['dose', 'strength', 'frequency', 'duration', 'note'],
    'LAB_RESULT' => ['value', 'unit', 'range', 'note'],
    _ => ['note'],
  };
  @override
  void dispose() {
    for (final row in rows) {
      row.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(
      widget.editing
          ? 'تعديل البند'
          : widget.image == null
          ? 'إضافة للسجل'
          : 'مراجعة المسودة',
    ),
    content: SizedBox(
      width: 480,
      child: Form(
        key: form,
        child: ListView(
          shrinkWrap: true,
          children: [
            if (widget.editing)
              const Text(
                'تعديل بند منشور في بطاقة الطوارئ بيوقف الرابط الحالي لحد ما تنشر الملخص من جديد.',
              ),
            if (widget.image != null) ...[
              InteractiveViewer(
                child: Image.memory(
                  widget.image!,
                  height: 180,
                  fit: BoxFit.contain,
                ),
              ),
              const Text(
                'راجع القراءة والوحدات على الصورة. الحقول غير المقروءة ممكن تسيبها فاضية.',
              ),
            ],
            if (widget.kind == null)
              DropdownButtonFormField<String>(
                initialValue: kind,
                items: kinds.entries
                    .map(
                      (e) =>
                          DropdownMenuItem(value: e.key, child: Text(e.value)),
                    )
                    .toList(),
                onChanged: (value) => setState(() => kind = value!),
              ),
            for (final row in rows) ...[
              TextFormField(
                controller: row.title,
                maxLength: 180,
                decoration: const InputDecoration(labelText: 'الاسم أو الوصف'),
                validator: (value) =>
                    value?.trim().isEmpty ?? true ? 'أدخل الاسم' : null,
              ),
              for (final key in visibleFields)
                TextFormField(
                  controller: row.values[key],
                  maxLength: 500,
                  decoration: InputDecoration(labelText: fields[key]),
                ),
              TextFormField(
                controller: row.date,
                decoration: const InputDecoration(
                  labelText: 'التاريخ (YYYY-MM-DD)',
                ),
                validator: (value) =>
                    (value?.isNotEmpty ?? false) &&
                        !RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(value!)
                    ? 'اكتب التاريخ بالصيغة الظاهرة'
                    : null,
              ),
              const Divider(),
            ],
            if (widget.image != null) ...[
              OutlinedButton(
                onPressed: rows.length < 16
                    ? () => setState(() => rows.add(EntryRow({})))
                    : null,
                child: const Text('إضافة بند'),
              ),
              if (rows.length > 1)
                TextButton(
                  onPressed: () => setState(() => rows.removeLast().dispose()),
                  child: const Text('حذف آخر بند'),
                ),
              CheckboxListTile(
                value: checked,
                title: const Text('راجعت البنود على الصورة'),
                onChanged: (value) => setState(() => checked = value!),
              ),
            ],
          ],
        ),
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('رجوع'),
      ),
      if (widget.image != null)
        TextButton(
          onPressed: () => Navigator.pop(context, <Map<String, dynamic>>[]),
          child: const Text('رفض المسودة'),
        ),
      FilledButton(
        onPressed: widget.image != null && !checked
            ? null
            : () {
                if (!form.currentState!.validate()) return;
                Navigator.pop(
                  context,
                  rows
                      .map(
                        (row) => <String, dynamic>{
                          'kind': kind,
                          'title': row.title.text.trim(),
                          if (row.date.text.isNotEmpty)
                            'occurredOn': row.date.text,
                          'details': {
                            for (final field in visibleFields)
                              if (widget.editing ||
                                  row.values[field]!.text.trim().isNotEmpty)
                                field: row.values[field]!.text.trim(),
                          },
                        },
                      )
                      .toList(),
                );
              },
        child: Text(widget.image != null ? 'اعتماد في السجل' : 'حفظ'),
      ),
    ],
  );
}

class ChooseSummary extends StatefulWidget {
  const ChooseSummary({
    super.key,
    required this.entries,
    required this.active,
    this.next,
    this.lookup,
  });
  final List<dynamic> entries;
  final bool active;
  final String? next;
  final Future<Map<String, dynamic>> Function(String, String?)? lookup;
  @override
  State<ChooseSummary> createState() => _ChooseSummaryState();
}

class _ChooseSummaryState extends State<ChooseSummary> {
  final name = TextEditingController();
  final search = TextEditingController();
  final selected = <String, dynamic>{};
  late List<dynamic> entries = widget.entries;
  late String? next = widget.next;
  String query = '';
  bool loading = false, error = false;
  bool consent = false, rotate = false;

  Future<void> load(String q, [String? after]) async {
    final lookup = widget.lookup;
    if (lookup == null || loading) return;
    setState(() {
      loading = true;
      error = false;
    });
    try {
      final result = await lookup(q, after);
      if (!mounted) return;
      final page = result['items'] as List<dynamic>;
      setState(() {
        entries = after == null ? page : [...entries, ...page];
        next = result['next'] as String?;
        query = q;
      });
    } catch (_) {
      if (mounted) setState(() => error = true);
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  @override
  void dispose() {
    name.dispose();
    search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('ملخص الطوارئ'),
    content: SizedBox(
      width: 440,
      child: ListView(
        shrinkWrap: true,
        children: [
          const Text(
            'البنود المختارة والجرعة المسجلة للدواء ممكن يشوفها أي شخص معاه الكود.',
          ),
          TextField(
            controller: name,
            maxLength: 120,
            decoration: const InputDecoration(labelText: 'اسم للعرض (اختياري)'),
          ),
          if (widget.lookup != null) ...[
            TextField(
              controller: search,
              maxLength: 120,
              textInputAction: TextInputAction.search,
              decoration: const InputDecoration(
                labelText: 'ابحث عن بند للطوارئ',
              ),
              onSubmitted: (value) => load(value.trim()),
            ),
            OutlinedButton(
              onPressed: loading ? null : () => load(search.text.trim()),
              child: const Text('بحث'),
            ),
          ],
          if (error) const Text('تعذّر تحميل البنود. جرّب البحث مرة تانية.'),
          if (entries.isEmpty && !loading && !error)
            const Text('أضف حالة مرضية أو حساسية أو دواء إلى السجل.'),
          for (final entry in entries)
            CheckboxListTile(
              value: selected.containsKey(entry['id']),
              title: Text(entry['title'] as String),
              subtitle: Text(
                [
                  kinds[entry['kind']],
                  if (entry['kind'] == 'MEDICATION') entry['details']?['dose'],
                ].whereType<String>().join(' · '),
              ),
              onChanged: (value) => setState(() {
                final id = entry['id'] as String;
                if (value != true) {
                  selected.remove(id);
                } else if (selected.length < 20) {
                  selected[id] = entry;
                }
                consent = false;
              }),
            ),
          if (next != null)
            OutlinedButton(
              onPressed: loading ? null : () => load(query, next),
              child: const Text('عرض بنود أقدم'),
            ),
          if (selected.isNotEmpty)
            Wrap(
              spacing: 6,
              children: [
                for (final entry in selected.entries)
                  InputChip(
                    label: Text(entry.value['title'] as String),
                    onDeleted: () => setState(() {
                      selected.remove(entry.key);
                      consent = false;
                    }),
                  ),
              ],
            ),
          if (widget.active)
            CheckboxListTile(
              value: rotate,
              title: const Text('استبدال الكود الحالي'),
              onChanged: (value) => setState(() => rotate = value!),
            ),
          CheckboxListTile(
            value: consent,
            title: const Text('أوافق على مشاركة البنود المحددة'),
            onChanged: (value) => setState(() => consent = value!),
          ),
        ],
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('رجوع'),
      ),
      FilledButton(
        onPressed: !consent || selected.isEmpty
            ? null
            : () => Navigator.pop(context, <String, dynamic>{
                'ids': selected.keys.toList(),
                'versions': [
                  for (final entry in selected.values) entry['version'] ?? 0,
                ],
                'name': name.text,
                'consent': true,
                'rotate': rotate,
              }),
        child: const Text('تحقق وانشر'),
      ),
    ],
  );
}

class InvitationDialog extends StatefulWidget {
  const InvitationDialog({super.key});
  @override
  State<InvitationDialog> createState() => _InvitationDialogState();
}

class _InvitationDialogState extends State<InvitationDialog> {
  final input = TextEditingController();
  @override
  void dispose() {
    input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('دعوة الشركة'),
    content: TextField(
      controller: input,
      textDirection: TextDirection.ltr,
      maxLength: 43,
      autocorrect: false,
      onChanged: (_) => setState(() {}),
      decoration: const InputDecoration(labelText: 'الكود من البريد'),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('رجوع'),
      ),
      FilledButton(
        onPressed: RegExp(r'^[\w-]{43}$').hasMatch(input.text.trim())
            ? () => Navigator.pop(context, input.text.trim())
            : null,
        child: const Text('قبول'),
      ),
    ],
  );
}
