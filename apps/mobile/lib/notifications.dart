import 'dart:async';
import 'dart:convert';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:uuid/uuid.dart';

const notificationTitles = {
  'document_approved': 'تم تحديث مستند',
  'document_rejected': 'تم تحديث مستند',
  'doctor_reply': 'وصل رد من طبيبك',
  'appointment_reminder': 'تذكير بموعد',
  'support_reply': 'وصل رد من الدعم',
};
const notificationPreferenceTitles = {
  'document_approved': 'اعتماد المستندات',
  'document_rejected': 'رفض المستندات',
  'doctor_reply': 'ردود الطبيب',
  'appointment_reminder': 'تذكير المواعيد',
  'support_reply': 'رسائل الدعم',
};

const _storage = FlutterSecureStorage();
final _tray = FlutterLocalNotificationsPlugin();
const _activeKey = 'meditrust_push_active';
const _installationKey = 'meditrust_push_installation';
const _seenKey = 'meditrust_push_seen';
final _eventPattern = RegExp(r'^[a-f0-9-]{36}$');

bool get pushConfigured =>
    !kIsWeb &&
    (defaultTargetPlatform == TargetPlatform.android ||
        defaultTargetPlatform == TargetPlatform.iOS) &&
    const String.fromEnvironment('FIREBASE_PROJECT_ID') != '' &&
    const String.fromEnvironment('FIREBASE_APP_ID') != '' &&
    const String.fromEnvironment('FIREBASE_API_KEY') != '' &&
    const String.fromEnvironment('FIREBASE_SENDER_ID') != '';

Future<void> _firebase() async {
  if (Firebase.apps.isNotEmpty) return;
  await Firebase.initializeApp(
    options: const FirebaseOptions(
      apiKey: String.fromEnvironment('FIREBASE_API_KEY'),
      appId: String.fromEnvironment('FIREBASE_APP_ID'),
      messagingSenderId: String.fromEnvironment('FIREBASE_SENDER_ID'),
      projectId: String.fromEnvironment('FIREBASE_PROJECT_ID'),
      iosBundleId: String.fromEnvironment('FIREBASE_IOS_BUNDLE_ID'),
    ),
  );
}

Future<void> _initializeTray(void Function(String)? opened) async {
  await _tray.initialize(
    settings: const InitializationSettings(
      android: AndroidInitializationSettings('@mipmap/ic_launcher'),
      iOS: DarwinInitializationSettings(
        requestAlertPermission: false,
        requestBadgePermission: false,
        requestSoundPermission: false,
      ),
    ),
    onDidReceiveNotificationResponse: (response) {
      final value = response.payload;
      if (value != null && _eventPattern.hasMatch(value)) opened?.call(value);
    },
  );
}

Future<void> _present(RemoteMessage message) async {
  final id = message.data['eventId'];
  final title = notificationTitles[message.data['type']];
  if (id is! String ||
      !_eventPattern.hasMatch(id) ||
      title == null ||
      await _storage.read(key: _activeKey) != 'yes') {
    return;
  }
  final previous =
      jsonDecode(await _storage.read(key: _seenKey) ?? '[]') as List;
  if (previous.contains(id)) return;
  final number = id.codeUnits.fold<int>(
    0,
    (value, byte) => ((value * 31) + byte) & 0x7fffffff,
  );
  await _tray.show(
    id: number,
    title: title,
    body: 'افتح ملفي لعرض التفاصيل.',
    payload: id,
    notificationDetails: const NotificationDetails(
      android: AndroidNotificationDetails(
        'meditrust_updates',
        'تحديثات ملفي',
        importance: Importance.high,
        priority: Priority.high,
        visibility: NotificationVisibility.private,
      ),
      iOS: DarwinNotificationDetails(),
    ),
  );
  await _storage.write(
    key: _seenKey,
    value: jsonEncode([
      ...previous.skip(previous.length > 127 ? previous.length - 127 : 0),
      id,
    ]),
  );
}

@pragma('vm:entry-point')
Future<void> handleBackgroundPush(RemoteMessage message) async {
  await _firebase();
  await _initializeTray(null);
  await _present(message);
}

class PushNotifications {
  StreamSubscription<String>? _refresh;
  StreamSubscription<RemoteMessage>? _foreground;
  StreamSubscription<RemoteMessage>? _opened;
  String? _installation;
  bool _initialized = false;

  Future<String?> initialize(void Function(String) open) async {
    if (!pushConfigured || _initialized) return null;
    await _firebase();
    FirebaseMessaging.onBackgroundMessage(handleBackgroundPush);
    await _initializeTray(open);
    _foreground = FirebaseMessaging.onMessage.listen(
      (message) => unawaited(_present(message).catchError((_) {})),
    );
    _opened = FirebaseMessaging.onMessageOpenedApp.listen((message) {
      final id = message.data['eventId'];
      if (id is String && _eventPattern.hasMatch(id)) open(id);
    });
    _initialized = true;
    final launch = await _tray.getNotificationAppLaunchDetails();
    return launch?.didNotificationLaunchApp == true
        ? launch?.notificationResponse?.payload
        : (await FirebaseMessaging.instance.getInitialMessage())
                  ?.data['eventId']
              as String?;
  }

  Future<void> enable(
    Future<void> Function(Map<String, String>) register,
  ) async {
    if (!_initialized) return;
    final permission = await FirebaseMessaging.instance.requestPermission();
    if (permission.authorizationStatus != AuthorizationStatus.authorized &&
        permission.authorizationStatus != AuthorizationStatus.provisional) {
      return;
    }
    await FirebaseMessaging.instance.setAutoInitEnabled(true);
    await _storage.write(key: _activeKey, value: 'yes');
    await sync(register);
  }

  Future<void> sync(Future<void> Function(Map<String, String>) register) async {
    if (!_initialized || await _storage.read(key: _activeKey) != 'yes') return;
    _installation ??=
        await _storage.read(key: _installationKey) ?? const Uuid().v4();
    await _storage.write(key: _installationKey, value: _installation);
    Future<void> update(String token) async {
      if (await _storage.read(key: _activeKey) != 'yes') return;
      await register({
        'installationId': _installation!,
        'token': token,
        'platform': defaultTargetPlatform == TargetPlatform.iOS
            ? 'ios'
            : 'android',
      });
    }

    await _refresh?.cancel();
    final confirmed = Completer<void>();
    _refresh = FirebaseMessaging.instance.onRegistered.listen((token) async {
      try {
        await update(token);
        if (!confirmed.isCompleted) confirmed.complete();
      } catch (error, stack) {
        if (!confirmed.isCompleted) confirmed.completeError(error, stack);
      }
    });
    await FirebaseMessaging.instance.register();
    await confirmed.future.timeout(const Duration(seconds: 20));
  }

  Future<void> unregister(Future<void> Function(String) remove) async {
    await _storage.delete(key: _activeKey);
    await _refresh?.cancel();
    final id = _installation ?? await _storage.read(key: _installationKey);
    try {
      if (id != null) await remove(id);
    } finally {
      try {
        if (_initialized) {
          await _tray.cancelAll();
          await FirebaseMessaging.instance.setAutoInitEnabled(false);
          await FirebaseMessaging.instance.unregister();
        }
      } finally {
        await _storage.delete(key: _installationKey);
        await _storage.delete(key: _seenKey);
        _installation = null;
      }
    }
  }

  void dispose() {
    unawaited(_refresh?.cancel());
    unawaited(_foreground?.cancel());
    unawaited(_opened?.cancel());
  }
}
