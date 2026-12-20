import React, { useEffect, useState } from 'react';
import { SectionTitle } from './workspace.jsx';

const titles = {
  document_approved: 'تم تحديث مستند', document_rejected: 'تم تحديث مستند', doctor_reply: 'وصل رد من طبيبك',
  appointment_reminder: 'تذكير بموعد', support_reply: 'وصل رد من الدعم',
};
const preferences = { ...titles, document_approved: 'اعتماد المستندات', document_rejected: 'رفض المستندات' };
const date = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });

export function NotificationsPage({ api, navigate }) {
  const [rows, setRows] = useState(null);
  const [options, setOptions] = useState([]);
  const [messages, setMessages] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.all([api('/me/notifications'), api('/me/notification-preferences')])
      .then(([items, settings]) => { if (live) { setRows(items); setOptions(settings); } })
      .catch(() => { if (live) setError('تعذّر تحميل الإشعارات.'); });
    return () => { live = false; };
  }, [api]);

  async function open(row) {
    setBusy(true);
    setError('');
    try {
      const current = await api(`/me/notifications/${row.id}`);
      await api(`/me/notifications/${row.id}/read`, { body: {} });
      setRows((items) => items.map((item) => item.id === row.id ? { ...item, readAt: new Date().toISOString() } : item));
      if (current.type === 'appointment_reminder') navigate('tasks');
      else if (current.type === 'doctor_reply') setMessages((await api('/me/doctor-messages')).filter((item) => item.id === current.resourceId).map((item) => item.message));
      else if (current.type === 'support_reply') setMessages((await api(`/me/support/${current.resourceId}/messages`)).map((item) => item.message));
      else location.assign(`/v1/me/documents/${current.resourceId}/image`);
    } catch { setError('تعذّر فتح الإشعار.'); }
    finally { setBusy(false); }
  }

  async function change(type, enabled) {
    setBusy(true);
    setError('');
    try {
      await api('/me/notification-preferences', { body: { type, enabled } });
      setOptions((items) => items.map((item) => item.type === type ? { ...item, enabled } : item));
    } catch { setError('تعذّر حفظ التفضيل.'); }
    finally { setBusy(false); }
  }

  return <>
    <SectionTitle title="الإشعارات" detail="تابع التحديثات الجديدة لملفك الطبي." />
    {error && <p role="alert" className="error">{error}</p>}
    <div className="two-col">
      <section className="panel">
        <h2>التحديثات</h2>
        {!rows && !error && <p role="status">جاري تحميل الإشعارات…</p>}
        {rows?.length === 0 && <p className="empty">لا توجد تحديثات حتى الآن.</p>}
        {rows?.map((row) => <div className="record" key={row.id}><div><strong>{titles[row.type]}</strong><small>{date.format(new Date(row.availableAt))} · {row.readAt ? 'تمت القراءة' : 'جديد'}</small></div>
          <button className="ghost" disabled={busy} onClick={() => open(row)}>عرض</button></div>)}
        {messages.length > 0 && <section className="form"><h3>الردود</h3>{messages.map((message, index) => <p key={index}>{message}</p>)}<button className="secondary" onClick={() => setMessages([])}>إغلاق الردود</button></section>}
      </section>
      <section className="panel form">
        <h2>تفضيلات الإشعارات</h2>
        {options.map(({ type, enabled }) => <label key={type}><input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => change(type, event.target.checked)} /> {preferences[type]}</label>)}
      </section>
    </div>
  </>;
}
