import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:medical_portal/main.dart';

void main() {
  testWidgets('signed out experience is RTL', (tester) async {
    FlutterSecureStorage.setMockInitialValues({});
    await tester.pumpWidget(const MedicalPortal());
    await tester.pumpAndSettle();
    final signIn = find.text('دخول الأفراد');
    expect(signIn, findsOneWidget);
    expect(find.text('إنشاء حساب'), findsOneWidget);
    expect(find.text('نسيت كلمة المرور؟'), findsOneWidget);
    expect(find.text('الدخول باستخدام Google'), findsNothing);
    expect(find.text('دخول الشركات في المتصفح'), findsOneWidget);
    expect(Directionality.of(tester.element(signIn)), TextDirection.rtl);
    expect(find.byType(NavigationBar), findsNothing);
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
