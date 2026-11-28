import React, { useEffect, useState } from 'react';
import { Activity, SectionTitle } from './workspace.jsx';

const types = { HELP: 'دعم الحساب', CORRECTION: 'تصحيح بيانات', DELETION: 'طلب حذف بيانات' };
const states = { OPEN: 'مفتوح', IN_PROGRESS: 'قيد المراجعة', RESOLVED: 'مغلق' };
const date = (value) => new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium' }).format(new Date(value));

function useRows(api, path) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    setRows(null);
    setError(false);
    api(path).then((items) => { if (current) setRows(items); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [api, path]);
  return [rows, setRows, error];
}

function RowStatus({ rows, error, empty }) {
  if (error) return <p role="alert">تعذّر تحميل البيانات. جرّب تحديث الصفحة.</p>;
  if (!rows) return <p role="status">جاري التحميل…</p>;
  return rows.length ? null : <p>{empty}</p>;
}

export function PublicInformation({ page, Brand }) {
  return <main className="emergency-page">
    <header><Brand /><a className="quiet" href="/">الصفحة الرئيسية</a></header>
    <article className="panel">
      {page === '/privacy' ? <div className="form">
        <h1>خصوصية بياناتك</h1>
        <p>ملفي بيحفظ بيانات الحساب والعضوية والبنود والمستندات اللي تضيفها لسجلك الصحي.</p>
        <p>إدارة الشركة تستخدم بيانات العضوية لإدارة الأعضاء والدعوات. صاحب الملف هو اللي يختار البنود اللي تظهر في بطاقة الطوارئ، وأي شخص معاه الكود يقدر يفتح الملخص المنشور.</p>
        <p>تقدر توقف مشاركة البطاقة من حسابك، وتنزّل نسخة من بنود السجل بعد التحقق بخطوتين. من الدعم تقدر تطلب تصحيح بيانات أو حذفها عشان يتراجع طلبك.</p>
        <a className="quiet" href="/support">الدعم وطلبات البيانات</a>
      </div> : page === '/support' ? <div className="form">
        <h1>الدعم</h1>
        <p>سجّل الدخول لإرسال طلب مساعدة أو طلب بخصوص بياناتك ومتابعة حالته.</p>
        <a className="button" href="/login?page=support">الدخول لطلبات الدعم</a>
        <a className="quiet" href="/v1/auth/recover">نسيت كلمة المرور؟</a>
        <a className="quiet" href="/privacy">خصوصية بياناتك</a>
      </div> : <div className="form">
        <h1>الصفحة غير موجودة</h1>
        <p>راجع عنوان الرابط أو ارجع للصفحة الرئيسية.</p>
        <a className="button" href="/">العودة للرئيسية</a>
      </div>}
    </article>
  </main>;
}

export function AccountPage({ user, mode, api, run, saving, onName }) {
  return <>
    <SectionTitle title="حسابي والأمان" />
    <div className="two-col">
      <section className="panel">
        <h2>بيانات الحساب</h2>
        <form className="form" onSubmit={(event) => {
          event.preventDefault();
          const displayName = new FormData(event.currentTarget).get('displayName');
          run(async () => onName((await api('/me/account', { body: { displayName } })).displayName));
        }}>
          <label>اسم العرض <input name="displayName" required maxLength={80} defaultValue={user.name ?? ''} /></label>
          <label>بريد الدخول <input type="email" dir="ltr" readOnly value={user.email} /></label>
          <button disabled={saving}>حفظ اسم العرض</button>
        </form>
      </section>
      <section className="panel form">
        <h2>كلمة المرور والجلسات</h2>
        <a className="button secondary" href={`/v1/auth/password?mode=${mode}`}>تغيير كلمة المرور</a>
        <a className="quiet" href="/v1/auth/sessions">عرض جلسات الدخول وإنهاؤها في Keycloak</a>
        <a className="quiet" href="/privacy">خصوصية بياناتك</a>
      </section>
    </div>
  </>;
}

export function SupportPage({ api, run, saving, operator = false, companyEmail }) {
  const path = operator ? '/operations/support' : '/me/support';
  const [rows, setRows, error] = useRows(api, path);
  return <>
    <SectionTitle title={operator ? 'إدارة طلبات الدعم' : 'الدعم وطلبات البيانات'} />
    {!operator && <section className="panel">
      <form className="form" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = Object.fromEntries(new FormData(form));
        run(async () => {
          const row = await api(path, { body: input });
          setRows((previous) => [row, ...(previous ?? [])]);
          form.reset();
        });
      }}>
        <label>نوع الطلب <select name="kind">{Object.entries(types).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
        <label>وصف الطلب <textarea name="message" required maxLength={1000} rows={4} placeholder="وصف مختصر من غير تفاصيل طبية" /></label>
        <button disabled={saving || rows === null}>إرسال الطلب</button>
        {companyEmail && <a className="quiet" href={`mailto:${companyEmail}`}>التواصل مع دعم الشركة</a>}
      </form>
    </section>}
    <section className="panel">
      <h2>{operator ? 'الطلبات' : 'طلباتي'}</h2>
      <RowStatus rows={rows} error={error} empty="مفيش طلبات لعرضها." />
      {rows?.map((row) => <div className="record" key={row.id}>
        <div><strong>{types[row.kind]} · {states[row.status]}</strong><small>{date(row.createdAt)} {operator && <bdi>{row.user.email}</bdi>}</small><p>{row.message}</p></div>
        {operator && <label>الحالة <select value={row.status} disabled={saving} onChange={(event) => {
          const status = event.target.value;
          run(async () => {
            const updated = await api(`${path}/${row.id}/state`, { body: { status } });
            setRows((previous) => previous.map((item) => item.id === row.id ? { ...item, ...updated } : item));
          });
        }}>{Object.entries(states).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
      </div>)}
      {operator && <a className="quiet" href="/v1/auth/login?mode=operations">إعادة التحقق بخطوتين</a>}
    </section>
  </>;
}

export function PlatformAccounts({ api, run, saving }) {
  const [query, setQuery] = useState('');
  const [rows, setRows, error] = useRows(api, `/operations/accounts?${new URLSearchParams({ q: query })}`);
  return <>
    <SectionTitle title="إدارة الحسابات" />
    <section className="panel">
      <form className="filter-form" onSubmit={(event) => { event.preventDefault(); setQuery(new FormData(event.currentTarget).get('q').trim()); }}>
        <label>البريد أو اسم العرض <input name="q" maxLength={120} type="search" /></label>
        <button>بحث</button>
      </form>
      <RowStatus rows={rows} error={error} empty="مفيش حسابات مطابقة." />
      {rows?.map((row) => <div className="record" key={row.id}>
        <div><strong><bdi>{row.displayName || row.email}</bdi></strong><small><bdi>{row.email}</bdi> · {row.disabledAt ? 'موقوف' : 'نشط'}</small></div>
        {row.platformRole === 'USER' && <button className="secondary" disabled={saving} onClick={() => {
          const disabled = !row.disabledAt;
          if (disabled && !window.confirm('إيقاف الحساب وإنهاء صلاحية دخوله الحالية؟')) return;
          run(async () => {
            const updated = await api(`/operations/accounts/${row.id}/state`, { body: { disabled } });
            setRows((previous) => previous?.map((item) => item.id === row.id ? updated : item));
          });
        }}>{row.disabledAt ? 'إعادة التفعيل' : 'إيقاف الحساب'}</button>}
      </div>)}
      <a className="quiet" href="/v1/auth/login?mode=operations">إعادة التحقق بخطوتين</a>
    </section>
  </>;
}

export function PlatformActivity({ api }) {
  const [rows, , error] = useRows(api, '/operations/activity');
  return <>
    <SectionTitle title="سجل عمليات المنصة" />
    {rows ? <Activity items={rows} title="العمليات الإدارية الأخيرة" references /> : <RowStatus rows={rows} error={error} />}
  </>;
}
