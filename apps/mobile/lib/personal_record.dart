import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'local_document_experiment.dart';

enum RecordCategory {
  prescription(
    'الروشتات',
    'روشتة',
    Icons.receipt_long,
    'medicine names and their recorded doses',
  ),
  report(
    'التقارير الطبية',
    'تقرير',
    Icons.description_outlined,
    'reported findings, test names and recorded values',
  ),
  medication(
    'الأدوية',
    'دواء',
    Icons.medication_outlined,
    'medication names and recorded schedules',
  );

  const RecordCategory(this.label, this.item, this.icon, this.focus);
  final String label, item, focus;
  final IconData icon;
}

class _Record {
  const _Record(this.id, this.kind, this.title, this.text, this.hasImage);
  final String id, title, text;
  final RecordCategory kind;
  final bool hasImage;

  Map<String, Object> toJson() => {
    'kind': kind.name,
    'title': title,
    'text': text,
    'image': hasImage,
  };
}

class _DeviceFiles {
  static const _channel = MethodChannel('medical_portal/personal_records');

  static Future<List<_Record>> list() async {
    final names = await _channel.invokeListMethod<String>('list') ?? [];
    return Future.wait(
      names.map((name) async {
        final bytes = await read(name);
        final data = jsonDecode(utf8.decode(bytes)) as Map<String, dynamic>;
        return _Record(
          name.split('.').first,
          RecordCategory.values.byName(data['kind'] as String),
          data['title'] as String,
          data['text'] as String,
          data['image'] as bool,
        );
      }),
    );
  }

  static Future<Uint8List> read(String name) async =>
      (await _channel.invokeMethod<Uint8List>('read', {'name': name}))!;

  static Future<void> write(String name, Uint8List bytes) =>
      _channel.invokeMethod<void>('write', {'name': name, 'bytes': bytes});

  static Future<void> save(_Record record, Uint8List? image) async {
    if (image != null) await write('${record.id}.image', image);
    try {
      await write(
        '${record.id}.record',
        Uint8List.fromList(utf8.encode(jsonEncode(record.toJson()))),
      );
    } catch (_) {
      if (image != null) await remove('${record.id}.image');
      rethrow;
    }
  }

  static Future<void> remove(String name) =>
      _channel.invokeMethod<void>('delete', {'name': name});
}

String _newId() {
  final random = Random.secure();
  return List.generate(
    16,
    (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();
}

class PersonalRecord extends StatefulWidget {
  const PersonalRecord({super.key});

  @override
  State<PersonalRecord> createState() => _PersonalRecordState();
}

class _PersonalRecordState extends State<PersonalRecord> {
  static const channel = MethodChannel('medical_portal/local_ocr');
  RecordCategory category = RecordCategory.prescription;
  late Future<List<_Record>> records = load();

  Future<List<_Record>> load() async {
    await channel.invokeMethod<void>('privateScreen', true);
    return _DeviceFiles.list();
  }

  @override
  void dispose() {
    unawaited(
      channel
          .invokeMethod<void>('privateScreen', false)
          .catchError((Object _) {}),
    );
    super.dispose();
  }

  Future<void> open([_Record? record]) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => _RecordEditor(category: category, record: record),
      ),
    );
    if (mounted) {
      final refreshed = _DeviceFiles.list();
      setState(() {
        records = refreshed;
      });
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('ملفي الصحي على الجهاز')),
    bottomNavigationBar: NavigationBar(
      selectedIndex: category.index,
      onDestinationSelected: (index) =>
          setState(() => category = RecordCategory.values[index]),
      destinations: [
        for (final kind in RecordCategory.values)
          NavigationDestination(icon: Icon(kind.icon), label: kind.label),
      ],
    ),
    floatingActionButton: FloatingActionButton.extended(
      onPressed: () => open(),
      icon: const Icon(Icons.add),
      label: Text('إضافة ${category.item}'),
    ),
    body: FutureBuilder<List<_Record>>(
      future: records,
      builder: (context, snapshot) {
        if (snapshot.hasError) {
          return Center(
            child: FilledButton.tonal(
              onPressed: () {
                final retry = load();
                setState(() {
                  records = retry;
                });
              },
              child: const Text('تعذّر فتح الملف. حاول تاني'),
            ),
          );
        }
        if (!snapshot.hasData) {
          return const Center(child: CircularProgressIndicator());
        }
        final items = snapshot.data!.where((entry) => entry.kind == category);
        return ListView(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 88),
          children: [
            if (items.isEmpty)
              Text('أضف أول ${category.item} لملفك على الجهاز.'),
            for (final entry in items)
              Card(
                child: ListTile(
                  leading: Icon(entry.kind.icon),
                  title: Text(entry.title),
                  trailing: const Icon(Icons.chevron_right),
                  onTap: () => open(entry),
                ),
              ),
          ],
        );
      },
    ),
  );
}

class _RecordEditor extends StatefulWidget {
  const _RecordEditor({required this.category, this.record});
  final RecordCategory category;
  final _Record? record;

  @override
  State<_RecordEditor> createState() => _RecordEditorState();
}

class _RecordEditorState extends State<_RecordEditor> {
  late final title = TextEditingController(text: widget.record?.title);
  late final notes = TextEditingController(text: widget.record?.text);
  late final id = widget.record?.id ?? _newId();
  late final category = widget.record?.kind ?? widget.category;
  Uint8List? newImage;
  List<String> excerpts = [];
  String? message;
  bool busy = false;
  bool get hasImage => newImage != null || widget.record?.hasImage == true;

  @override
  void dispose() {
    title.dispose();
    notes.dispose();
    super.dispose();
  }

  Future<void> run(Future<void> Function() action) async {
    if (busy) return;
    setState(() {
      busy = true;
      message = null;
    });
    try {
      await action();
    } on LocalModelMissing {
      if (mounted) setState(() => message = 'ملف Qwen غير متاح على الجهاز.');
    } catch (_) {
      if (mounted) setState(() => message = 'تعذّر إتمام العملية على الجهاز.');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<Uint8List> loadImage() async =>
      newImage ?? await _DeviceFiles.read('$id.image');

  Future<void> pickImage() async {
    final bytes = await _PersonalRecordState.channel.invokeMethod<Uint8List>(
      'pickSourceImage',
    );
    if (bytes == null || !mounted) return;
    setState(() {
      newImage = bytes;
      excerpts = [];
    });
  }

  Future<void> recognize() async {
    final text = await readLocalPrintedText(await loadImage());
    if (!mounted) return;
    setState(() {
      if (text.isEmpty || text.length > 8000) {
        message = 'تعذّرت قراءة الصورة. تقدر تكتب أو تلصق النص.';
      } else {
        notes.text = text;
        excerpts = [];
        message = 'راجع النص المقروء وقارنه بالصورة قبل الحفظ.';
      }
    });
  }

  Future<void> analyze() async {
    final selected = await draftOnDevice(notes.text, focus: category.focus);
    if (mounted) {
      setState(() {
        excerpts = selected;
        if (selected.isEmpty) {
          message = 'الموديل ما اختارش بنود من النص. راجع النص أو عدّله.';
        }
      });
    }
  }

  Future<void> save() async {
    if (title.text.trim().isEmpty || (!hasImage && notes.text.trim().isEmpty)) {
      setState(() => message = 'اكتب عنوان وأضف صورة أو نص.');
      return;
    }
    await _DeviceFiles.save(
      _Record(id, category, title.text.trim(), notes.text.trim(), hasImage),
      newImage,
    );
    if (mounted) Navigator.pop(context);
  }

  Future<void> preview() async {
    final bytes = await loadImage();
    if (!mounted) return;
    final image = ResizeImage(
      MemoryImage(bytes),
      width: 1600,
      allowUpscaling: false,
    );
    await showDialog<void>(
      context: context,
      builder: (context) => Dialog(
        child: InteractiveViewer(
          child: Image(image: image, fit: BoxFit.contain),
        ),
      ),
    );
    await image.evict();
  }

  Future<void> delete() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('حذف من الجهاز'),
        content: Text('حذف «${widget.record!.title}» وصورته من الملف؟'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('احذف'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await _DeviceFiles.remove('$id.record');
    if (widget.record!.hasImage) await _DeviceFiles.remove('$id.image');
    if (mounted) Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !busy,
    child: Scaffold(
      appBar: AppBar(
        title: Text(
          widget.record == null ? 'إضافة ${category.item}' : category.item,
        ),
        actions: [
          if (widget.record != null)
            IconButton(
              tooltip: 'حذف',
              onPressed: busy ? null : () => run(delete),
              icon: const Icon(Icons.delete_outline),
            ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          TextField(
            controller: title,
            enabled: !busy,
            maxLength: 120,
            autocorrect: false,
            enableSuggestions: false,
            enableIMEPersonalizedLearning: false,
            decoration: const InputDecoration(labelText: 'العنوان'),
          ),
          Wrap(
            spacing: 8,
            children: [
              if (!hasImage)
                OutlinedButton.icon(
                  onPressed: busy ? null : () => run(pickImage),
                  icon: const Icon(Icons.image_outlined),
                  label: const Text('أضف صورة'),
                ),
              if (hasImage) ...[
                OutlinedButton(
                  onPressed: busy ? null : () => run(preview),
                  child: const Text('عرض الصورة'),
                ),
                if (notes.text.trim().isEmpty)
                  OutlinedButton(
                    onPressed: busy ? null : () => run(recognize),
                    child: const Text('قراءة النص الإنجليزي المطبوع'),
                  ),
              ],
            ],
          ),
          TextField(
            controller: notes,
            enabled: !busy,
            minLines: 4,
            maxLines: 8,
            maxLength: 8000,
            autocorrect: false,
            enableSuggestions: false,
            enableIMEPersonalizedLearning: false,
            onChanged: (_) => setState(() => excerpts = []),
            decoration: InputDecoration(
              labelText: category == RecordCategory.medication
                  ? 'الجرعة والتعليمات المكتوبة'
                  : 'نص المستند',
            ),
          ),
          OutlinedButton.icon(
            onPressed: busy || notes.text.trim().isEmpty
                ? null
                : () => run(analyze),
            icon: const Icon(Icons.auto_awesome),
            label: const Text('استخرج أهم البنود على الجهاز'),
          ),
          if (busy) const LinearProgressIndicator(),
          if (message != null) Text(message!),
          if (excerpts.isNotEmpty) ...[
            const ListTile(
              title: Text('بنود من نص المستند'),
              subtitle: Text('قارن البنود بالنص الأصلي.'),
            ),
            for (final line in excerpts)
              ListTile(dense: true, title: SelectableText(line)),
          ],
          const SizedBox(height: 12),
          FilledButton(
            onPressed: busy ? null : () => run(save),
            child: const Text('حفظ على الجهاز'),
          ),
        ],
      ),
    ),
  );
}
