import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:medical_portal/main.dart';

void main() {
  test(
    'upload requires advertised processing and consent for external calls',
    () {
      final available = documentProcessingOptions({
        'providers': ['manual', 'local', 'openai', 'unknown'],
      });

      String? uploadPath(
        DocumentProcessing mode, {
        bool consent = false,
        Set<DocumentProcessing>? options,
      }) => documentUploadPath(
        kind: 'LAB_REPORT',
        available: options ?? available,
        mode: mode,
        externalConsent: consent,
      );

      expect(available, {
        DocumentProcessing.manual,
        DocumentProcessing.local,
        DocumentProcessing.openai,
      });
      expect(uploadPath(DocumentProcessing.manual, options: const {}), isNull);
      expect(uploadPath(DocumentProcessing.claude, consent: true), isNull);
      expect(uploadPath(DocumentProcessing.openai), isNull);
      expect(
        uploadPath(DocumentProcessing.openai, consent: true),
        '/me/documents?kind=LAB_REPORT&provider=openai&consent=1',
      );
      expect(
        uploadPath(DocumentProcessing.local, consent: true),
        '/me/documents?kind=LAB_REPORT&provider=local',
      );
      expect(documentProcessingOptions(null), isEmpty);
      expect(
        documentProcessingOptions({
          'providers': ['openai'],
        }),
        isEmpty,
      );
    },
  );

  testWidgets('signed out experience is RTL', (tester) async {
    FlutterSecureStorage.setMockInitialValues({});
    await tester.pumpWidget(const MedicalPortal());
    await tester.pumpAndSettle();
    final signIn = find.text('دخول الأفراد');
    expect(signIn, findsOneWidget);
    expect(find.text('إنشاء حساب'), findsOneWidget);
    expect(find.text('نسيت كلمة المرور؟'), findsOneWidget);
    expect(find.text('الدخول باستخدام Google'), findsOneWidget);
    expect(find.text('ملفي الصحي على الجهاز'), findsOneWidget);
    expect(find.text('دخول الشركات في المتصفح'), findsOneWidget);
    expect(Directionality.of(tester.element(signIn)), TextDirection.rtl);
    expect(find.byType(NavigationBar), findsNothing);
  });

  testWidgets('local records can be created and reopened while signed out', (
    tester,
  ) async {
    FlutterSecureStorage.setMockInitialValues({});
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    const files = MethodChannel('medical_portal/personal_records');
    const device = MethodChannel('medical_portal/local_ocr');
    final records = <String, Uint8List>{};
    messenger.setMockMethodCallHandler(device, (call) async => null);
    messenger.setMockMethodCallHandler(files, (call) async {
      switch (call.method) {
        case 'list':
          return records.keys.toList();
        case 'write':
          records[call.arguments['name'] as String] =
              call.arguments['bytes'] as Uint8List;
          return null;
        case 'read':
          return records[call.arguments['name'] as String];
      }
      throw UnsupportedError(call.method);
    });
    addTearDown(() {
      messenger.setMockMethodCallHandler(files, null);
      messenger.setMockMethodCallHandler(device, null);
    });
    await tester.pumpWidget(const MedicalPortal());
    await tester.pumpAndSettle();
    await tester.tap(find.text('ملفي الصحي على الجهاز'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('الأدوية'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('إضافة دواء'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).at(0), 'عنصر تجريبي');
    await tester.enterText(find.byType(TextField).at(1), 'نص تجريبي للحفظ');
    await tester.ensureVisible(find.text('حفظ على الجهاز'));
    await tester.tap(find.text('حفظ على الجهاز'));
    await tester.pumpAndSettle();
    expect(records, hasLength(1));
    expect(find.text('عنصر تجريبي'), findsOneWidget);
    await tester.tap(find.text('الروشتات'));
    await tester.pumpAndSettle();
    expect(find.text('عنصر تجريبي'), findsNothing);
    await tester.tap(find.text('الأدوية'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('عنصر تجريبي'));
    await tester.pumpAndSettle();
    expect(find.text('نص تجريبي للحفظ'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pumpAndSettle();
  });

  testWidgets('a follow-up cannot be saved before setting a deadline', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: AddTaskDialog())),
    );
    final save = find.widgetWithText(FilledButton, 'حفظ');
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    await tester.enterText(find.byType(TextField), 'زيارة تجريبية');
    await tester.pump();
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
  });

  testWidgets('publishing requires selection and consent', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: ChooseSummary(
            entries: [
              {'id': 'example', 'title': 'حساسية تجريبية', 'kind': 'ALLERGY'},
            ],
            active: false,
          ),
        ),
      ),
    );
    final action = find.widgetWithText(FilledButton, 'تحقق وانشر');
    expect(tester.widget<FilledButton>(action).onPressed, isNull);
    await tester.tap(find.text('حساسية تجريبية'));
    await tester.pump();
    expect(tester.widget<FilledButton>(action).onPressed, isNull);
    await tester.tap(find.text('أوافق على مشاركة البنود المحددة'));
    await tester.pump();
    expect(tester.widget<FilledButton>(action).onPressed, isNotNull);
  });

  testWidgets('editing opens the current entry and its date', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: EditEntries(
            kind: 'CONDITION',
            editing: true,
            extracted: [
              {
                'title': 'حالة تجريبية',
                'occurredOn': '2026-11-25T00:00:00.000Z',
              },
            ],
          ),
        ),
      ),
    );
    expect(find.text('تعديل البند'), findsOneWidget);
    expect(find.text('حالة تجريبية'), findsOneWidget);
    expect(find.text('2026-11-25'), findsOneWidget);
  });
}
