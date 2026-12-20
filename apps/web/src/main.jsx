import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import QRCode from "qrcode";
import { AccountPage, PlatformAccounts, PlatformActivity, PublicInformation, SupportPage } from "./account-pages.jsx";
import "./styles.css";
import "./workspace.css";
import { NotificationsPage } from "./notifications.jsx";
import {
  Activity,
  PersonalOverview,
  SectionTitle,
  Stat,
  TaskCenter,
  WorkspaceShell,
} from "./workspace.jsx";

const label = {
  ALLERGY: "حساسية",
  CONDITION: "حالة مرضية",
  MEDICATION: "دواء",
  LAB_RESULT: "نتيجة تحليل",
  PRESCRIPTION: "روشتة",
  LAB_REPORT: "تحليل",
  QUEUED: "بانتظار المعالجة",
  PROCESSING: "قيد القراءة",
  REVIEW: "جاهز للمراجعة",
  APPROVED: "معتمَد",
  REJECTED: "مرفوض",
  FAILED: "تعذّرت القراءة",
  PENDING: "بانتظار التفعيل",
  ACTIVE: "مفعّلة",
  dose: "الجرعة",
  strength: "التركيز",
  frequency: "التكرار",
  duration: "المدة",
  value: "القيمة",
  unit: "الوحدة",
  range: "المدى المرجعي",
  note: "ملاحظات",
};
const kinds = ["CONDITION", "ALLERGY", "MEDICATION", "LAB_RESULT"];
const keys = {
  MEDICATION: ["dose", "strength", "frequency", "duration", "note"],
  LAB_RESULT: ["value", "unit", "range", "note"],
};
const day = (value, lang = "ar") =>
  value
    ? new Intl.DateTimeFormat(lang, {
        dateStyle: "medium",
        timeZone: "UTC",
      }).format(new Date(value))
    : "—";

async function api(
  path,
  {
    body,
    type = "application/json",
    method = body === undefined ? "GET" : "POST",
  } = {},
) {
  const headers = { "X-Portal-Request": "1" };
  if (body !== undefined) headers["Content-Type"] = type;
  const response = await fetch(`/v1${path}`, {
    method,
    headers,
    body:
      type === "application/json" && body !== undefined
        ? JSON.stringify(body)
        : body,
  });
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(result.message || "تعذّر إتمام الطلب"), {
      status: response.status,
    });
  return result;
}

function Brand() {
  return (
    <a className="brand" href="/">
      <span className="brand-mark" aria-hidden="true">
        +
      </span>
      <strong>ملفي</strong>
    </a>
  );
}
function Empty({ children }) {
  return <p className="empty">{children}</p>;
}
function ErrorText({ error }) {
  return (
    error && (
      <p className="error" role="alert">
        {error.status === 401
          ? "انتهت الجلسة. سجّل دخولك مرة أخرى."
          : error.message}
      </p>
    )
  );
}

function CardSummary({ data, lang = "ar" }) {
  const en = lang === "en";
  const titles = en
    ? {
        ALLERGY: "Allergies",
        CONDITION: "Relevant conditions",
        MEDICATION: "Current medications",
      }
    : {
        ALLERGY: "الحساسية",
        CONDITION: "الحالات المرضية",
        MEDICATION: "الأدوية الحالية",
      };
  return (
    <div className="summary" dir={en ? "ltr" : "rtl"}>
      {data.name && <h2>{data.name}</h2>}
      {Object.entries(titles).map(([kind, title]) => {
        const entries = data.entries.filter((item) => item.kind === kind);
        return (
          <section key={kind}>
            <h3>{title}</h3>
            {entries.length ? (
              <ul>
                {entries.map((entry, i) => (
                  <li key={`${kind}-${i}`}>
                    <strong>{entry.title}</strong>
                    {entry.dose && <span> · {entry.dose}</span>}
                    <small>
                      {entry.source === "SELF_REPORTED"
                        ? en
                          ? "Self-reported"
                          : "أضافها صاحب الملف"
                        : en
                          ? "Reviewed by the record owner"
                          : "راجعها صاحب الملف"}{" "}
                      · {day(entry.reviewedAt, lang)}
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <p>
                {en ? "No information shared" : "لم تُشارك معلومات في هذا القسم"}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

function EmergencyPage() {
  const [lang, language] = useState("ar");
  const [state, setState] = useState(null);
  const en = lang === "en";
  useEffect(() => {
    const tag = document.createElement("meta");
    tag.name = "robots";
    tag.content = "noindex, nofollow, noarchive";
    document.head.append(tag);
    const token = location.hash.slice(1);
    if (!/^[\w-]{43}$/.test(token)) {
      setState(false);
      return;
    }
    api("/emergency/lookup", { body: { token } })
      .then(setState)
      .catch(() => setState(false));
  }, []);
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = en ? "ltr" : "rtl";
  }, [lang]);
  return (
    <main className="emergency-page">
      <header>
        <Brand />
        <button className="ghost" onClick={() => language(en ? "ar" : "en")}>
          {en ? "العربية" : "English"}
        </button>
      </header>
      <article className="panel">
        <p className="eyebrow">{en ? "Medical portal" : "بوابة الملف الطبي"}</p>
        <h1>{en ? "Emergency summary" : "ملخص الطوارئ"}</h1>
        {state ? (
          <>
            <p className="muted">
              {en ? "Published" : "آخر نشر"} · {day(state.publishedAt, lang)}
            </p>
            <CardSummary data={state.summary} lang={lang} />
          </>
        ) : (
          <p role="status">
            {state === null
              ? en
                ? "Loading summary…"
                : "جاري تحميل الملخص…"
              : en
                ? "This card is unavailable."
                : "هذه البطاقة غير متاحة."}
          </p>
        )}
      </article>
    </main>
  );
}

function SignIn({ error }) {
  return (
    <div className="portal-landing">
      <header className="landing-header">
        <Brand />
        <nav aria-label="البوابة">
          <a href="#personal">للأفراد</a>
          <a href="#companies">للشركات</a>
          <a className="landing-login" href="/login">
            تسجيل الدخول
          </a>
        </nav>
      </header>
      <main className="landing-main">
        <section className="landing-intro">
          <div>
            <h1>
              سجلك الطبي،
              <br />
              من أول زيارة.
            </h1>
            <p>
              رتّب الروشتات والتحاليل، تابع مواعيدك، وخلّي ملخص الطوارئ في متناولك
              وقت الحاجة.
            </p>
            <div className="actions">
              <a
                className="button landing-primary"
                href="/login?mode=individual"
              >
                دخول الأفراد
              </a>
              <a
                className="button landing-login"
                href="/login?mode=company"
              >
                دخول الشركات
              </a>
            </div>
            <ErrorText error={error} />
          </div>
          <div
            className="landing-index"
            aria-label="الصفحات المتاحة في البوابة"
          >
            <span className="landing-index-heading">
              <span aria-hidden="true">✚</span> جوّه ملفي
            </span>
            <a href="#personal">
              <span className="landing-icon" aria-hidden="true">
                ▤
              </span>
              <span>
                <strong>السجل والمستندات</strong>
                <small>حالات وأدوية وتحاليل</small>
              </span>
            </a>
            <a href="#personal">
              <span className="landing-icon" aria-hidden="true">
                ◷
              </span>
              <span>
                <strong>المواعيد والمتابعات</strong>
                <small>قائمة شخصية حسب الموعد</small>
              </span>
            </a>
            <a href="#emergency-card">
              <span className="landing-icon" aria-hidden="true">
                ◇
              </span>
              <span>
                <strong>بطاقة الطوارئ</strong>
                <small>ملخص تختار بياناته بنفسك</small>
              </span>
            </a>
          </div>
        </section>
        <section className="landing-detail" id="personal">
          <div>
            <h2>الملف الطبي للأفراد</h2>
            <p>ابحث في تاريخك الطبي وراجع البيانات المقروءة من المستندات.</p>
          </div>
          <div className="landing-feature-grid">
            <article>
              <h3>السجل الطبي</h3>
              <p>ابحث بالاسم وصفّي السجل حسب نوع البند.</p>
            </article>
            <article>
              <h3>مركز المستندات</h3>
              <p>ارفع صورة وراجع المسودة بجانب المستند.</p>
            </article>
            <article id="emergency-card">
              <h3>بطاقة الطوارئ</h3>
              <p>اختار الملخص، اطبع الكود، أو أوقف الرابط من حسابك.</p>
            </article>
          </div>
        </section>
        <section className="landing-detail landing-company" id="companies">
          <div>
            <h2>مساحة مستقلة لكل شركة</h2>
            <p>
              مديرو الشركة يديروا العضويات والدعوات، ويضبطوا اسم البوابة ولونها
              وطريقة التواصل مع الدعم.
            </p>
          </div>
          <a
            className="button landing-login"
            href="/login?mode=company"
          >
            دخول الشركات
          </a>
        </section>
      </main>
      <footer className="landing-footer">
        <Brand />
        <div className="actions">
          <a href="/privacy">الخصوصية</a>
          <a href="/support">الدعم</a>
          <a href="/login?mode=operations">دخول إدارة المنصة</a>
        </div>
      </footer>
    </div>
  );
}

const accessModes = {
  individual: { title: "حساب فرد", icon: "◎", detail: "سجلك الصحي، المستندات وبطاقة الطوارئ", action: "الدخول بالإيميل وكلمة المرور" },
  company: { title: "حساب شركة", icon: "▦", detail: "مساحة الشركة، العضويات والدعوات", action: "دخول الشركات" },
  operations: { title: "إدارة المنصة", icon: "◇", detail: "مراجعة طلبات تفعيل الشركات", action: "دخول إدارة المنصة" },
};

function AccessPage() {
  const query = new URLSearchParams(location.search);
  const requested = query.get("mode");
  const [mode, setMode] = useState(Object.hasOwn(accessModes, requested) ? requested : "individual");
  const [signInOptions, setSignInOptions] = useState(null);
  const message = query.get("error");
  const returnTo = ["account", "support"].includes(query.get("page")) ? `&page=${query.get("page")}` : "";
  const current = accessModes[mode];
  useEffect(() => {
    api("/auth/options").then(setSignInOptions).catch(() => {});
  }, []);
  return (
    <main className="access-layout">
      <section className="access-aside">
        <Brand />
        <h1>ادخل على مساحة ملفي</h1>
        <p>اختار حسابك علشان تفتح سجلك الصحي أو تدير عضويات شركتك.</p>
      </section>
      <section className="access-panel" aria-labelledby="access-title">
        <a className="quiet access-home" href="/">الصفحة الرئيسية</a>
        <h2 id="access-title">تسجيل الدخول</h2>
        <fieldset className="access-options">
          <legend>نوع الحساب</legend>
          {Object.entries(accessModes).filter(([value]) => value !== "operations" || requested === "operations").map(([value, option]) => (
            <label className="access-option" key={value}>
              <input type="radio" name="account-type" value={value} checked={mode === value} onChange={() => setMode(value)} />
              <span className="access-icon" aria-hidden="true">{option.icon}</span>
              <span><strong>{option.title}</strong><small>{option.detail}</small></span>
            </label>
          ))}
        </fieldset>
        {message === "unavailable" && <p className="error" role="alert">خدمة تسجيل الدخول غير متاحة حاليًا. حاول مرة أخرى.</p>}
        {message === "callback" && <p className="error" role="alert">تسجيل الدخول ما اكتملش. جرّب تبدأ الجلسة من جديد.</p>}
        <a className="button access-submit" href={`/v1/auth/login?mode=${mode}${returnTo}`}>{current.action}</a>
        {signInOptions?.google === true && mode === "individual" && (
          <a className="button secondary access-submit access-google" href="/v1/auth/google">الدخول باستخدام Google</a>
        )}
        {mode !== "operations" && signInOptions && signInOptions.selfService !== false && (
          <div className="access-links">
            <a className="quiet" href="/v1/auth/register">إنشاء حساب</a>
            <a className="quiet" href="/v1/auth/recover">نسيت كلمة المرور؟</a>
          </div>
        )}
        {(signInOptions?.selfService === false || message === "managed") && (
          <p className="access-hint">تواصل مع الإدارة لإنشاء حساب أو إعادة تعيين كلمة المرور.</p>
        )}
        {mode !== "individual" && <p className="access-hint">جهّز رمز التحقق بخطوتين للدخول.</p>}
      </section>
    </main>
  );
}

function EntryForm({
  initial = {},
  onlyKind,
  disabled,
  onSave,
  caption = "حفظ في السجل",
}) {
  const [kind, setKind] = useState(onlyKind ?? initial.kind ?? "CONDITION");
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const details = { ...initial.details, ...Object.fromEntries(
          (keys[kind] ?? ["note"]).map((key) => [
            key,
            String(values.get(key) ?? "").trim() || null,
          ]),
        ) };
        onSave({
          kind,
          title: values.get("title"),
          details,
          occurredOn: values.get("date") || undefined,
        });
      }}
    >
      {!onlyKind && (
        <label>
          النوع
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            {kinds.map((key) => (
              <option value={key} key={key}>
                {label[key]}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        الاسم أو الوصف
        <input
          name="title"
          defaultValue={initial.title ?? ""}
          required
          maxLength={180}
        />
      </label>
      <div className="fields">
        {(keys[kind] ?? ["note"]).map((key) => (
          <label key={key}>
            {label[key]}
            <input
              name={key}
              defaultValue={initial.details?.[key] ?? ""}
              maxLength={500}
            />
          </label>
        ))}
      </div>
      <label>
        تاريخ المستند أو الواقعة
        <input type="date" name="date" defaultValue={initial.occurredOn?.slice(0, 10) ?? ""} />
      </label>
      <button disabled={disabled}>{caption}</button>
    </form>
  );
}

function Review({ doc, run, onClose }) {
  const kind = doc.kind === "PRESCRIPTION" ? "MEDICATION" : "LAB_RESULT";
  const [rows, setRows] = useState(
    doc.draft?.rows?.length ? doc.draft.rows : [{}],
  );
  const [reviewed, setReviewed] = useState(false);
  return (
    <section className="panel">
      <header className="section-head">
        <h2>راجع {label[doc.kind]}</h2>
        <button className="ghost" onClick={onClose}>
          إغلاق
        </button>
      </header>
      <div className="review-grid">
        <img
          className="source"
          src={`/v1/me/documents/${doc.id}/image`}
          alt="صورة المستند المرفوع"
        />
        <div>
          <p className="muted">
            راجع كل قيمة ووحدة على الصورة قبل الاعتماد. الحقول الفارغة تحتاج
            مراجعة.
          </p>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const corrected = rows.map((_, i) => ({
                kind,
                title: data.get(`title-${i}`),
                occurredOn: data.get(`date-${i}`) || undefined,
                details: Object.fromEntries(
                  keys[kind].map((key) => [
                    key,
                    String(data.get(`${key}-${i}`) ?? "").trim() || null,
                  ]),
                ),
              }));
              run(async () => {
                await api(`/me/extractions/${doc.id}/approve`, {
                  body: { version: doc.version, rows: corrected },
                });
                onClose();
              });
            }}
          >
            {rows.map((row, i) => (
              <fieldset key={i}>
                <legend>
                  {label[kind]} {i + 1}
                </legend>
                <label>
                  الاسم
                  <input
                    name={`title-${i}`}
                    required
                    maxLength={180}
                    defaultValue={row.title ?? ""}
                  />
                </label>
                <div className="fields">
                  {keys[kind].map((key) => (
                    <label key={key}>
                      {label[key]}
                      <input
                        name={`${key}-${i}`}
                        maxLength={500}
                        defaultValue={row.details?.[key] ?? ""}
                      />
                    </label>
                  ))}
                </div>
                <label>
                  التاريخ
                  <input name={`date-${i}`} type="date" />
                </label>
              </fieldset>
            ))}
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={rows.length >= 16}
                onClick={() => setRows([...rows, {}])}
              >
                إضافة بند
              </button>
              <button
                type="button"
                className="secondary"
                disabled={rows.length <= 1}
                onClick={() => setRows(rows.slice(0, -1))}
              >
                حذف آخر بند
              </button>
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={reviewed}
                onChange={(e) => setReviewed(e.target.checked)}
              />{" "}
              راجعت البنود على المصدر
            </label>
            <div className="actions">
              <button disabled={!reviewed}>اعتماد في السجل</button>
              <button
                type="button"
                className="ghost"
                onClick={() =>
                  run(async () => {
                    await api(`/me/extractions/${doc.id}/reject`, {
                      body: { version: doc.version },
                    });
                    onClose();
                  })
                }
              >
                رفض المسودة
              </button>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}

function EmergencySettings({ card, run }) {
  const [chosen, setChosen] = useState([]);
  const [options, setOptions] = useState({ items: [], next: null });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(true);
  const [choiceError, setChoiceError] = useState(false);
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [preview, setPreview] = useState(false);
  const [qr, setQr] = useState("");
  useEffect(() => {
    let active = true;
    setQr("");
    if (card?.url)
      QRCode.toDataURL(card.url, {
        width: 340,
        margin: 4,
        errorCorrectionLevel: "M",
      })
        .then((url) => {
          if (active) setQr(url);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [card?.url]);
  async function loadChoices(q, after) {
    setBusy(true);
    setChoiceError(false);
    try {
      const result = await api(`/me/emergency/entries?${new URLSearchParams({ q, ...(after ? { after } : {}) })}`);
      setOptions((previous) => after ? { ...result, items: [...previous.items, ...result.items] } : result);
      setQuery(q);
    } catch {
      setChoiceError(true);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { loadChoices(""); }, []);
  const selected = chosen;
  const selectedIds = new Set(chosen.map((row) => row.id));
  function choose(entry, add) {
    setChosen((previous) => add ? [...previous, entry] : previous.filter((row) => row.id !== entry.id));
    setConsent(false);
  }
  function publish(rotate = false) {
    run(() =>
      api("/me/emergency", { body: { ids: selected.map((row) => row.id),
        versions: selected.map((row) => row.version), name, consent, rotate } }),
    );
  }
  return (
    <div className="two-col">
      <section className="panel">
        <h2>بيانات المشاركة</h2>
        <p className="muted">
          أي شخص معاه نسخة من الكود يقدر يفتح الملخص. اختار بس البنود اللي عاوز
          تشاركها.
        </p>
        <div className="form">
          <label>
            اسم للعرض (اختياري)
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
            />
          </label>
          <form className="filter-form" onSubmit={(event) => {
            event.preventDefault();
            loadChoices(new FormData(event.currentTarget).get("q").trim());
          }}>
            <label>ابحث عن بند للطوارئ <input type="search" name="q" maxLength={120} /></label>
            <button disabled={busy}>بحث</button>
          </form>
          {busy && <p role="status">جاري تحميل البنود…</p>}
          {choiceError && <p className="error" role="alert">تعذّر تحميل البنود. جرّب البحث مرة تانية.</p>}
          {!busy && !choiceError && !options.items.length && <Empty>مفيش بنود مطابقة. غيّر البحث أو أضف بندًا في السجل.</Empty>}
          {options.items.map((entry) => (
            <label key={entry.id} className="check">
              <input
                type="checkbox"
                checked={selectedIds.has(entry.id)}
                disabled={chosen.length === 20 && !selectedIds.has(entry.id)}
                onChange={(event) => choose(entry, event.target.checked)}
              />{" "}
              {label[entry.kind]} · {entry.title}
            </label>
          ))}
          {options.next && <button className="secondary" disabled={busy} onClick={() => loadChoices(query, options.next)}>عرض بنود أقدم</button>}
          {chosen.length > 0 && <div className="actions" aria-label="البنود المحددة">
            {chosen.map((entry) => <button key={entry.id} className="ghost" onClick={() => choose(entry, false)} aria-label={`إزالة ${entry.title} من الملخص`}>{entry.title} ×</button>)}
          </div>}
          <label className="check">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />{" "}
            أوافق على إتاحة البنود المحددة عبر رابط البطاقة
          </label>
          <div className="actions">
            <button
              className="secondary"
              disabled={!chosen.length}
              onClick={() => setPreview(!preview)}
            >
              {preview ? "إخفاء المعاينة" : "معاينة الملخص"}
            </button>
            <button
              disabled={!consent || !chosen.length}
              onClick={() => publish()}
            >
              {card?.active ? "تحديث الملخص" : "تفعيل البطاقة"}
            </button>
          </div>
          {preview && (
            <CardSummary
              data={{
                name,
                entries: selected.map((entry) => ({
                  ...entry,
                  dose: entry.details?.dose,
                  reviewedAt: entry.editedAt ?? entry.createdAt,
                  source: entry.documentId
                    ? "DOCUMENT_REVIEW"
                    : "SELF_REPORTED",
                })),
              }}
            />
          )}
          <a className="quiet" href="/v1/auth/login?mode=individual&stepup=1">
            إعادة التحقق عند طلب المصادقة
          </a>
        </div>
      </section>
      <section className="panel">
        <header className="section-head">
          <h2>بطاقة الطوارئ</h2>
          <span className={`badge ${card?.active ? "active" : ""}`}>
            {card?.active ? "مفعّلة" : "غير مفعّلة"}
          </span>
        </header>
        {card?.active && qr ? (
          <>
            <div className="print-card">
              <strong>ملفي · بطاقة طوارئ</strong>
              <img src={qr} alt="رمز QR لملخص الطوارئ" />
              <p>امسح الكود بكاميرا الموبايل</p>
            </div>
            <p className="muted">آخر نشر · {day(card.publishedAt)}</p>
            <CardSummary data={card.summary} />
            <div className="actions">
              <button onClick={() => window.print()}>طباعة أو حفظ PDF</button>
              {qr && <a className="button secondary" href={qr} download="my-emergency-qr.png">تنزيل QR</a>}
              <button
                className="secondary"
                disabled={!consent || !chosen.length}
                onClick={() => publish(true)}
              >
                استبدال الكود
              </button>
              <button
                className="ghost danger"
                onClick={() => {
                  if (window.confirm("إيقاف الرابط لكل النسخ المطبوعة؟"))
                    run(() => api("/me/emergency/revoke", { body: {} }));
                }}
              >
                إيقاف المشاركة
              </button>
            </div>
          </>
        ) : (
          <Empty>البطاقة تظهر هنا بعد نشر ملخص الطوارئ.</Empty>
        )}
      </section>
    </div>
  );
}

function InvitationCode({ invitation, onClose }) {
  const [status, setStatus] = useState("");
  return (
    <section className="panel" aria-label="كود الدعوة">
      <h3>كود الدعوة</h3>
      <p>الكود صالح لمرة واحدة لحد {day(invitation.expiresAt)}. شاركه مع <bdi>{invitation.email}</bdi>.</p>
      <input aria-label="كود الدعوة" value={invitation.token} readOnly dir="ltr" onFocus={(event) => event.currentTarget.select()} />
      <div className="actions">
        <button type="button" className="secondary" onClick={async () => {
          try {
            await navigator.clipboard.writeText(invitation.token);
            setStatus("تم نسخ الكود.");
          } catch {
            setStatus("حدد الكود وانسخه من الحقل.");
          }
        }}>نسخ الكود</button>
        <button type="button" className="ghost" onClick={onClose}>إغلاق</button>
      </div>
      {status && <small role="status">{status}</small>}
    </section>
  );
}

function Company({
  mode,
  run,
  requests,
  companies,
  queue,
  page,
  navigate,
  saving,
}) {
  const [selected, setSelected] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState("");
  const [state, setState] = useState("all");
  const [issued, setIssued] = useState(null);
  const company =
    companies.find((item) => item.companyId === selected) ?? companies[0];
  const base = company && "/companies/" + company.companyId;
  const scoped = data?.base === base ? data : null;

  async function load(path) {
    const [overview, members, invites] = await Promise.all([
      api(path + "/overview"),
      api(path + "/memberships"),
      api(path + "/invitations"),
    ]);
    return { base: path, overview, members, invites };
  }

  useEffect(() => {
    let active = true;
    setData(null);
    setError(null);
    setQuery("");
    setState("all");
    setIssued(null);
    if (base)
      load(base)
        .then((value) => {
          if (active) setData(value);
        })
        .catch((issue) => {
          if (active) setError(issue);
        });
    return () => {
      active = false;
    };
  }, [base]);
  useEffect(() => {
    setQuery("");
    setState("all");
    setIssued(null);
  }, [page]);

  if (mode === "operations")
    return (
      <>
        <SectionTitle
          title="طلبات الشركات"
          detail="فعّل الشركة وجهّز دعوة أول مسؤول."
        />
        <div className="stat-grid company-stats">
          <Stat
            icon="▣"
            label="طلبات تفعيل"
            value={queue.filter((item) => item.status === "PENDING").length}
          />
          <Stat
            icon="✉"
            tone="amber"
            label="بانتظار مسؤول"
            value={queue.filter((item) => item.status === "ACTIVE").length}
          />
        </div>
        <section className="panel company-panel">
          <h2>قائمة الطلبات</h2>
          {!queue.length && <Empty>مفيش طلبات معلّقة.</Empty>}
          {queue.map((item) => (
            <div className="record" key={item.id}>
              <div>
                <strong>{item.name}</strong>
                <small>{day(item.createdAt)}</small>
              </div>
              <div className="actions">
                <button disabled={saving} onClick={() => run(async () => {
                  setIssued(await api(`/operations/companies/${item.id}/activate`, { body: { delivery: "manual" } }));
                })}>{item.status === "ACTIVE" ? "تجديد كود المسؤول" : "تفعيل وإنشاء كود"}</button>
                <button className="secondary" disabled={saving} onClick={() => run(async () => {
                  await api(`/operations/companies/${item.id}/activate`, { body: { delivery: "email" } });
                  setIssued(null);
                })}>إرسال بالبريد</button>
              </div>
            </div>
          ))}
        </section>
        {issued?.token && <InvitationCode key={issued.id} invitation={issued} onClose={() => setIssued(null)} />}
      </>
    );

  if (page === "membership" || !base)
    return (
      <>
        <SectionTitle
          title="طلبات تسجيل الشركات"
          detail="تابع طلب التفعيل واقبل دعوة إدارة الشركة."
        />
        <div className="overview-columns">
          <section className="panel">
            <h2>الشركات اللي قدمت طلبات لها</h2>
            {!requests.length && <Empty>مفيش طلبات تسجيل حتى الآن.</Empty>}
            {requests.map((item) => (
              <div className="record" key={item.id}>
                <strong>{item.name}</strong>
                <span className="badge">{label[item.status]}</span>
              </div>
            ))}
            <h3>قبول دعوة الإدارة</h3>
            <InviteForm run={run} />
          </section>
          <section className="panel">
            <h2>طلب تسجيل شركة</h2>
            <form
              className="form"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                run(async () => {
                  await api("/company-requests", {
                    body: { name: new FormData(form).get("name") },
                  });
                  form.reset();
                });
              }}
            >
              <label>
                اسم الشركة
                <input name="name" required minLength={2} maxLength={120} />
              </label>
              <button disabled={saving}>إرسال طلب التفعيل</button>
            </form>
          </section>
        </div>
      </>
    );

  const title = {
    overview: "لوحة الشركة",
    members: "دليل الأعضاء",
    invitations: "إدارة الدعوات",
    settings: "إعدادات بوابة الشركة",
  }[page];
  const shown = scoped?.overview;
  const filter = (email) =>
    email.toLowerCase().includes(query.trim().toLowerCase());
  const inviteState = (item) =>
    item.consumedAt
      ? "accepted"
      : item.revokedAt
        ? "revoked"
        : new Date(item.expiresAt) <= new Date()
          ? "expired"
          : "pending";
  const inviteLabels = {
    pending: "قيد الانتظار",
    accepted: "مقبولة",
    revoked: "ملغاة",
    expired: "منتهية",
  };

  return (
    <>
      <SectionTitle
        title={title}
        detail={
          shown?.company.portalLabel ||
          shown?.company.name ||
          company.company.name
        }
        action={
          page === "overview" ? (
            <button onClick={() => navigate("invitations")}>إرسال دعوة</button>
          ) : undefined
        }
      />
      <div className="company-toolbar">
        <label>
          الشركة
          <select
            value={company.companyId}
            disabled={saving}
            onChange={(event) => setSelected(event.target.value)}
          >
            {companies.map((item) => (
              <option key={item.companyId} value={item.companyId}>
                {item.company.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorText error={error} />
      {!scoped ? (
        !error && (
          <section className="panel">
            <Empty>جاري تحميل بيانات الشركة…</Empty>
          </section>
        )
      ) : (
        <>
          {page === "overview" && (
            <div className="portal-overview">
              <div className="stat-grid company-stats">
                <Stat
                  icon="◇"
                  label="أعضاء نشطون"
                  value={shown.active}
                  onClick={() => navigate("members")}
                />
                <Stat
                  icon="✉"
                  tone="amber"
                  label="دعوات معلّقة"
                  value={shown.pending}
                  onClick={() => navigate("invitations")}
                />
                <Stat
                  icon="○"
                  tone="blue"
                  label="عضويات منتهية"
                  value={shown.ended}
                  onClick={() => navigate("members")}
                />
              </div>
              <div className="overview-columns">
                <Activity items={shown.activity} title="آخر عمليات الشركة" />
                <section className="panel">
                  <h2>بيانات البوابة</h2>
                  <p>{shown.company.portalLabel || shown.company.name}</p>
                  {shown.company.supportEmail && (
                    <p dir="ltr">{shown.company.supportEmail}</p>
                  )}
                  <button
                    className="secondary company-panel"
                    onClick={() => navigate("settings")}
                  >
                    تعديل الإعدادات
                  </button>
                </section>
              </div>
            </div>
          )}
          {page === "members" && (
            <section className="panel">
              <h2>الأعضاء</h2>
              <div className="filter-form">
                <label>
                  البحث بالبريد
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
                <label>
                  حالة العضوية
                  <select
                    value={state}
                    onChange={(event) => setState(event.target.value)}
                  >
                    <option value="all">الكل</option>
                    <option value="active">نشطة</option>
                    <option value="ended">منتهية</option>
                  </select>
                </label>
              </div>
              {scoped.members
                .filter(
                  (item) =>
                    filter(item.user.email) &&
                    (state === "all" ||
                      (state === "ended") === Boolean(item.endedAt)),
                )
                .map((item) => (
                  <div className="record" key={item.id}>
                    <div>
                      <strong dir="ltr">{item.user.email}</strong>
                      <small>
                        {item.endedAt ? "عضوية منتهية" : "عضوية نشطة"} ·{" "}
                        {day(item.joinedAt)}
                      </small>
                    </div>
                    {!item.endedAt && (
                      <button
                        disabled={saving}
                        className="ghost danger"
                        onClick={() => {
                          if (window.confirm("إنهاء العضوية؟"))
                            run(async () => {
                              await api(
                                base + "/memberships/" + item.id + "/end",
                                { body: {} },
                              );
                              setData(await load(base));
                            });
                        }}
                      >
                        إنهاء
                      </button>
                    )}
                  </div>
                ))}
              {!scoped.members.some(
                (item) =>
                  filter(item.user.email) &&
                  (state === "all" ||
                    (state === "ended") === Boolean(item.endedAt)),
              ) && <Empty>مفيش أعضاء مطابقين للفلاتر.</Empty>}
            </section>
          )}
          {page === "invitations" && (
            <div className="overview-columns">
              <section className="panel">
                <h2>متابعة الدعوات</h2>
                <div className="filter-form">
                  <label>
                    البحث بالبريد
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </label>
                  <label>
                    حالة الدعوة
                    <select
                      value={state}
                      onChange={(event) => setState(event.target.value)}
                    >
                      <option value="all">الكل</option>
                      {Object.entries(inviteLabels).map(([key, value]) => (
                        <option key={key} value={key}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {scoped.invites
                  .filter(
                    (item) =>
                      filter(item.email) &&
                      (state === "all" || state === inviteState(item)),
                  )
                  .map((item) => (
                    <div className="record" key={item.id}>
                      <div>
                        <strong dir="ltr">{item.email}</strong>
                        <small>تنتهي · {day(item.expiresAt)}</small>
                      </div>
                      <div className="actions">
                        <span className="badge">{inviteLabels[inviteState(item)]}</span>
                        {inviteState(item) === "pending" && <button className="ghost danger" disabled={saving} onClick={() => {
                          if (!window.confirm("إلغاء الدعوة؟ الكود الحالي هيبطل فورًا.")) return;
                          run(async () => {
                            await api(`${base}/invitations/${item.id}/revoke`, { body: {} });
                            setIssued((previous) => previous?.id === item.id ? null : previous);
                            setData(await load(base));
                          });
                        }}>إلغاء الدعوة</button>}
                      </div>
                    </div>
                  ))}
                {!scoped.invites.some(
                  (item) =>
                    filter(item.email) &&
                    (state === "all" || state === inviteState(item)),
                ) && <Empty>مفيش دعوات مطابقة للفلاتر.</Empty>}
              </section>
              <section className="panel">
                <h2>دعوة عضو</h2>
                <form
                  className="form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const fields = new FormData(form);
                    run(async () => {
                      const invitation = await api(base + "/invitations", {
                        body: { email: fields.get("email"), delivery: fields.get("delivery") },
                      });
                      setIssued(invitation.token ? { ...invitation, scope: base } : null);
                      form.reset();
                      setData(await load(base));
                    });
                  }}
                >
                  <label>
                    بريد العضو
                    <input name="email" type="email" required />
                  </label>
                  <label>
                    طريقة التسليم
                    <select name="delivery" defaultValue="manual">
                      <option value="manual">كود للتسليم المباشر</option>
                      <option value="email">إرسال بالبريد</option>
                    </select>
                  </label>
                  <button disabled={saving}>إنشاء دعوة</button>
                  <a className="quiet" href="/v1/auth/login?mode=company">إعادة التحقق بخطوتين</a>
                </form>
                {issued?.scope === base && <InvitationCode key={issued.id} invitation={issued} onClose={() => setIssued(null)} />}
              </section>
            </div>
          )}
          {page === "settings" && (
            <section className="panel company-settings" key={base}>
              <h2>هوية مساحة الشركة</h2>
              <p className="muted">
                الاسم ولون الهوية وبريد الدعم يظهروا للأعضاء النشطين في مساحة
                الشركة.
              </p>
              <form
                className="form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const values = new FormData(event.currentTarget);
                  const body = Object.fromEntries(
                    [...values].filter(([, value]) => String(value).trim()),
                  );
                  run(async () => {
                    await api(base + "/settings", { body });
                    setData(await load(base));
                  });
                }}
              >
                <label>
                  اسم العرض
                  <input
                    name="portalLabel"
                    defaultValue={shown.company.portalLabel ?? ""}
                    maxLength={100}
                    placeholder={shown.company.name}
                  />
                </label>
                <label>
                  بريد الدعم
                  <input
                    name="supportEmail"
                    type="email"
                    defaultValue={shown.company.supportEmail ?? ""}
                  />
                </label>
                <label>
                  لون الهوية
                  <input
                    name="accentColor"
                    type="color"
                    defaultValue={shown.company.accentColor ?? "#163569"}
                  />
                </label>
                <button disabled={saving}>حفظ الإعدادات</button>
                <a className="quiet" href="/v1/auth/login?mode=company">
                  إعادة التحقق من الحساب
                </a>
              </form>
            </section>
          )}
        </>
      )}
    </>
  );
}

function InviteForm({ run }) {
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        run(async () => {
          await api("/invitations/accept", {
            body: { token: String(new FormData(form).get("token")).trim() },
          });
          form.reset();
        });
      }}
    >
      <label>
        كود الدعوة
        <input
          name="token"
          required
          minLength={43}
          maxLength={43}
          dir="ltr"
          autoComplete="off"
        />
      </label>
      <button className="secondary">قبول الدعوة</button>
    </form>
  );
}

const processingNames = {
  manual: "مراجعة يدوية",
  local: "موديل محلي على خادم البوابة",
  openai: "OpenAI (ChatGPT)",
  claude: "Claude (Anthropic)",
};

function DocumentUpload({ run, saving }) {
  const [available, setAvailable] = useState([]);
  const [provider, setProvider] = useState("manual");
  const [consent, setConsent] = useState(false);
  const [optionsError, setOptionsError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const external = provider === "openai" || provider === "claude";

  useEffect(() => {
    let active = true;
    api("/me/documents/processing-options")
      .then(({ providers }) => {
        if (!Array.isArray(providers) || !providers.includes("manual")) {
          throw new Error("تعذّر تحميل طرق قراءة المستند.");
        }
        if (active) setAvailable(Object.keys(processingNames).filter((choice) => providers.includes(choice)));
      })
      .catch((error) => { if (active) setOptionsError(error); });
    return () => { active = false; };
  }, [attempt]);

  const canUpload = available.includes(provider) && (!external || consent);
  return (
    <section className="panel">
      <h2>رفع مستند</h2>
      <form className="form" onSubmit={(event) => {
        event.preventDefault();
        if (!canUpload) return;
        const form = event.currentTarget;
        const values = new FormData(form);
        const file = values.get("image");
        const query = new URLSearchParams({ kind: values.get("kind"), provider });
        if (external) query.set("consent", "1");
        run(async () => {
          try {
            await api(`/me/documents?${query}`, { body: file, type: file.type });
          } catch (error) {
            if (error.status === 409) {
              throw new Error("الصورة دي مرفوعة بطريقة قراءة تانية. افتحها من قائمة المستندات.");
            }
            throw error;
          }
          form.reset();
          setProvider("manual");
          setConsent(false);
        });
      }}>
        <label>
          نوع المستند
          <select name="kind" onChange={() => setConsent(false)}>
            <option value="PRESCRIPTION">روشتة</option>
            <option value="LAB_REPORT">تحليل</option>
          </select>
        </label>
        <label>
          طريقة قراءة المستند
          <select value={provider} disabled={!available.length || saving} onChange={(event) => {
            setProvider(event.target.value);
            setConsent(false);
          }}>
            {Object.entries(processingNames).map(([choice, name]) => (
              <option key={choice} value={choice} disabled={!available.includes(choice)}>
                {name}{available.length > 0 && !available.includes(choice) ? " · غير مفعّل" : ""}
              </option>
            ))}
          </select>
        </label>
        {provider === "local" && <small>الصورة تُقرأ على خادم البوابة من غير إرسالها لمزوّد خارجي.</small>}
        {external && (
          <label className="check">
            <input type="checkbox" checked={consent} required onChange={(event) => setConsent(event.target.checked)} />
            أوافق على إرسال الصورة دي إلى {processingNames[provider]} لقراءة المستند.
          </label>
        )}
        {optionsError && (
          <>
            <ErrorText error={optionsError} />
            <button type="button" className="secondary" onClick={() => {
              setOptionsError(null);
              setAttempt((value) => value + 1);
            }}>أعد تحميل طرق القراءة</button>
          </>
        )}
        <label className="upload-label">
          صورة واضحة للورقة
          <input name="image" required type="file" accept="image/jpeg,image/png" onChange={() => setConsent(false)} />
          <small>JPG أو PNG · لحد 6 ميجابايت</small>
        </label>
        <button disabled={saving || !canUpload}>رفع المستند</button>
      </form>
    </section>
  );
}

function Portal() {
  const query = new URLSearchParams(location.search);
  const requested = query.get("workspace");
  const mode =
    requested === "company" || requested === "operations"
      ? requested
      : "individual";
  const target = query.get("page");
  const [page, setPage] = useState(["account", "support"].includes(target) || (mode === "individual" && target === "timeline") ? target : "overview");
  const [user, setUser] = useState(undefined);
  const [entries, setEntries] = useState([]);
  const [next, setNext] = useState(null);
  const [filtered, setFiltered] = useState(null);
  const filterForm = useRef(null);
  const [searchFocus, setSearchFocus] = useState(false);
  const [criteria, setCriteria] = useState(null);
  const [editingEntry, setEditingEntry] = useState(null);
  const [docFilter, setDocFilter] = useState("all");
  const [stats, setStats] = useState({});
  const [activity, setActivity] = useState([]);
  const [tasks, setTasks] = useState({ open: [], completed: [] });
  const [documents, setDocuments] = useState([]);
  const [card, setCard] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [requests, setRequests] = useState([]);
  const [queue, setQueue] = useState([]);
  const [review, setReview] = useState(null);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState(null);
  const filterPath = (filter, cursor) =>
    `/me/medical-entries?${new URLSearchParams({ ...filter, ...(cursor ? { after: cursor } : {}) })}`;
  const navigate = (target) => {
    setPage(target);
    setReview(null);
    setEditingEntry(null);
    setNote("");
  };
  const startSearch = () => {
    navigate("timeline");
    setSearchFocus(true);
  };
  useEffect(() => {
    if (mode !== "individual" || !user) return;
    const shortcut = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        startSearch();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [mode, user]);
  useEffect(() => {
    if (searchFocus && page === "timeline") {
      filterForm.current?.elements.namedItem("q")?.focus();
      setSearchFocus(false);
    }
  }, [searchFocus, page]);
  async function refresh() {
    if (mode === "company") {
      const [workspace, all] = await Promise.all([
        api("/company-workspace"),
        api("/company-requests"),
      ]);
      setCompanies(workspace);
      setRequests(all);
    } else if (mode === "operations")
      setQueue(await api("/operations/company-requests"));
    else {
      const [timeline, docs, emergency, overview, reminders, events] =
        await Promise.all([
          api("/me/medical-entries"),
          api("/me/documents"),
          api("/me/emergency"),
          api("/me/overview"),
          api("/me/tasks"),
          api("/me/activity"),
        ]);
      setEntries(timeline.items);
      setNext(timeline.next);
      setDocuments(docs);
      setCard(emergency);
      setStats(overview);
      setTasks(reminders);
      setActivity(events);
      if (criteria) setFiltered(await api(filterPath(criteria)));
    }
  }
  useEffect(() => {
    api("/me")
      .catch(async (e) => {
        if (e.status !== 403) throw e;
        await api("/individuals/register", { body: {} });
        return api("/me");
      })
      .then((account) => {
        setUser(account);
        return refresh();
      })
      .catch((e) => {
        if (e.status === 401) setUser(null);
        else {
          setUser((prev) => prev ?? null);
          setError(e);
        }
      });
  }, []);
  const pending = documents.some(
    (doc) => doc.status === "QUEUED" || doc.status === "PROCESSING",
  );
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(
      () =>
        Promise.all([api("/me/documents"), api("/me/overview")])
          .then(([docs, summary]) => {
            setDocuments(docs);
            setStats(summary);
          })
          .catch(() => clearInterval(timer)),
      2500,
    );
    return () => clearInterval(timer);
  }, [pending]);
  async function run(action) {
    if (saving) return;
    setSaving(true);
    setNote("");
    setError(null);
    try {
      await action();
      await refresh();
      setNote("تم الحفظ.");
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }
  async function downloadHistory() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const data = await api("/me/medical-entries/export", { body: {} });
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "medical-history.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNote("تم تنزيل نسخة من السجل الصحي.");
    } catch (issue) {
      if (issue.status === 403) {
        location.assign("/v1/auth/login?mode=individual&stepup=1&page=timeline");
        return;
      }
      setError(issue);
    } finally {
      setSaving(false);
    }
  }
  if (user === undefined)
    return (
      <main className="emergency-page">
        <Brand />
        <Empty>جاري تحميل الحساب…</Empty>
      </main>
    );
  if (!user) return <SignIn error={error} />;
  const displayed = filtered?.items ?? entries;
  const timelineCursor = filtered ? filtered.next : next;
  const visibleDocuments = documents.filter(
    (doc) =>
      docFilter === "all" ||
      (docFilter === "pending"
        ? ["QUEUED", "PROCESSING"].includes(doc.status)
        : doc.status === docFilter),
  );
  return (
    <WorkspaceShell
      mode={mode}
      page={page}
      navigate={navigate}
      user={user}
      alerts={stats.documents?.REVIEW ?? 0}
      onUpload={() => navigate("documents")}
      onSearch={startSearch}
      onLogout={() =>
        api("/auth/logout", { body: {} })
          .then(() => location.assign("/"))
          .catch(setError)
      }
    >
      <ErrorText error={error} />
      <p className="notice" role="status">
        {saving ? "جاري الحفظ…" : note}
      </p>
      {page === "account" ? (
        <AccountPage user={user} mode={mode} api={api} run={run} saving={saving} onName={(name) => setUser((previous) => ({ ...previous, name }))} />
      ) : page === "support" ? (
        <SupportPage api={api} run={run} saving={saving} companyEmail={user.membership?.company?.supportEmail} />
      ) : mode === "operations" && page === "platform-accounts" ? (
        <PlatformAccounts api={api} run={run} saving={saving} />
      ) : mode === "operations" && page === "platform-support" ? (
        <SupportPage api={api} run={run} saving={saving} operator />
      ) : mode === "operations" && page === "platform-activity" ? (
        <PlatformActivity api={api} />
      ) : mode !== "individual" ? (
        <Company
          mode={mode}
          run={run}
          requests={requests}
          companies={companies}
          queue={queue}
          page={page}
          navigate={navigate}
          saving={saving}
        />
      ) : (
        <>
          {page === "overview" && (
            <PersonalOverview
              stats={stats}
              entries={entries}
              tasks={tasks.open}
              card={card}
              navigate={navigate}
              labels={label}
            />
          )}
          {page === "activity" && (
            <>
              <SectionTitle
                title="سجل النشاط"
                detail="آخر العمليات على حسابك، بما فيها فتح ملخص الطوارئ."
              />
              <Activity items={activity} />
            </>
          )}
          {page === "notifications" && <NotificationsPage api={api} navigate={navigate} />}
          {page === "tasks" && (
            <TaskCenter
              tasks={tasks}
              create={(body, reset) =>
                run(async () => {
                  await api("/me/tasks", { body });
                  reset();
                })
              }
              change={(id, completed) =>
                run(() => api(`/me/tasks/${id}/state`, { body: { completed } }))
              }
            />
          )}
          {page === "timeline" && (
            <>
              <button className="secondary" disabled={saving} onClick={downloadHistory}>تنزيل السجل الصحي</button>
              <SectionTitle
                title="السجل الطبي"
                detail="ابحث في تاريخك أو اعرض نوعًا محددًا من البنود."
              />
              <div className="two-col">
                <section className="panel">
                  <h2>التاريخ المرضي</h2>
                  <form
                    ref={filterForm}
                    className="filter-form"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      const values = new FormData(event.currentTarget);
                      const filter = Object.fromEntries(
                        [...values].filter(([, value]) => String(value).trim()),
                      );
                      try {
                        setFiltered(await api(filterPath(filter)));
                        setCriteria(filter);
                        setEditingEntry(null);
                      } catch (issue) {
                        setError(issue);
                      }
                    }}
                  >
                    <label>
                      بحث في العنوان
                      <input
                        name="q"
                        maxLength={120}
                        placeholder="اسم دواء أو حالة"
                        type="search"
                      />
                    </label>
                    <label>
                      نوع البند
                      <select name="kind">
                        <option value="">الكل</option>
                        {kinds.map((kind) => (
                          <option key={kind} value={kind}>
                            {label[kind]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      عرض البنود
                      <select name="archived">
                        <option value="">السجل الحالي</option>
                        <option value="1">الأرشيف</option>
                      </select>
                    </label>
                    <button>بحث</button>
                  </form>
                  {filtered && (
                    <button
                      className="ghost"
                      onClick={() => {
                        filterForm.current?.reset();
                        setFiltered(null);
                        setCriteria(null);
                        setEditingEntry(null);
                      }}
                    >
                      مسح الفلتر
                    </button>
                  )}
                  {!displayed.length && (
                    <Empty>
                      {filtered
                        ? "مفيش نتائج مطابقة للبحث."
                        : "لسه ما أضفتش أي بنود للسجل."}
                    </Empty>
                  )}
                  {displayed.map((entry) => (
                    <div className="record" key={entry.id}>
                      <div>
                        <small>
                          {label[entry.kind]} ·{" "}
                          {entry.documentId ? "من مستند راجعته" : "إدخال يدوي"}
                        </small>
                        <strong>{entry.title}</strong>
                        <small>
                          {Object.entries(entry.details ?? {})
                            .filter(([, value]) => value)
                            .map(([key, value]) => `${label[key]}: ${value}`)
                            .join(" · ")}
                        </small>
                      </div>
                      <div>
                        <time>{day(entry.occurredOn ?? entry.createdAt)}</time>
                        <div className="actions">
                          {!entry.archivedAt && <button className="secondary" disabled={saving} onClick={() => setEditingEntry(entry)}>تعديل</button>}
                          <button className="ghost" disabled={saving} onClick={() => {
                            const archived = !entry.archivedAt;
                            if (archived && !window.confirm("أرشفة البند؟ لو هو منشور في بطاقة الطوارئ، الرابط الحالي هيتوقف.")) return;
                            run(async () => {
                              await api(`/me/medical-entries/${entry.id}/archive`, { body: { version: entry.version, archived } });
                              setEditingEntry(null);
                            });
                          }}>{entry.archivedAt ? "استعادة" : "أرشفة"}</button>
                        </div>
                      </div>
                    </div>
                  ))}
                  {timelineCursor && (
                    <button
                      className="secondary"
                      onClick={() =>
                        api(filterPath(criteria ?? {}, timelineCursor))
                          .then((result) => {
                            if (filtered)
                              setFiltered({
                                items: [...displayed, ...result.items],
                                next: result.next,
                              });
                            else {
                              setEntries([...entries, ...result.items]);
                              setNext(result.next);
                            }
                          })
                          .catch(setError)
                      }
                    >
                      عرض المزيد
                    </button>
                  )}
                </section>
                <section className="panel">
                  <h2>{editingEntry ? "تعديل البند" : "إضافة للسجل"}</h2>
                  {editingEntry && <>
                    <p>تعديل بند منشور في بطاقة الطوارئ بيوقف الرابط الحالي لحد ما تنشر الملخص من جديد.</p>
                    <button type="button" className="ghost" onClick={() => setEditingEntry(null)}>إلغاء التعديل</button>
                  </>}
                  <EntryForm key={editingEntry?.id ?? "new"} initial={editingEntry ?? {}} onlyKind={editingEntry?.kind}
                    disabled={saving} caption={editingEntry ? "حفظ التعديل" : "حفظ في السجل"}
                    onSave={(row) => run(async () => {
                      if (editingEntry) {
                        await api(`/me/medical-entries/${editingEntry.id}/edit`, { body: { ...row, version: editingEntry.version } });
                        setEditingEntry(null);
                      } else await api("/me/medical-entries", { body: row });
                    })} />
                </section>
              </div>
            </>
          )}
          {page === "documents" &&
            (review ? (
              <Review
                key={review.id}
                doc={review}
                run={run}
                onClose={() => setReview(null)}
              />
            ) : (
              <>
                <SectionTitle
                  title="مركز المستندات"
                  detail="تابع حالة القراءة وراجع البيانات المستخرجة قبل إدخالها في سجلك."
                />
                <div className="two-col">
                  <section className="panel">
                    <h2>مستنداتي</h2>
                    <div className="segmented" aria-label="حالة المستند">
                      {[
                        ["all", "الكل"],
                        ["REVIEW", "تحتاج مراجعة"],
                        ["pending", "قيد القراءة"],
                        ["APPROVED", "معتمدة"],
                        ["FAILED", "لم تُقرأ"],
                      ].map(([id, name]) => (
                        <button
                          key={id}
                          type="button"
                          className={docFilter === id ? "is-active" : ""}
                          onClick={() => setDocFilter(id)}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                    {!visibleDocuments.length && (
                      <Empty>
                        {documents.length
                          ? "مفيش مستندات في الحالة دي."
                          : "الروشتات والتحاليل المرفوعة هتظهر هنا."}
                      </Empty>
                    )}
                    {visibleDocuments.map((doc) => (
                      <div className="record" key={doc.id}>
                        <div>
                          <strong>{label[doc.kind]}</strong>
                          <small>{day(doc.createdAt)}{Object.hasOwn(processingNames, doc.requestedProvider) ? ` · ${processingNames[doc.requestedProvider]}` : ""}</small>
                        </div>
                        <div className="actions">
                          <span
                            className={`badge ${doc.status === "REVIEW" ? "active" : ""}`}
                          >
                            {label[doc.status]}
                          </span>
                          {doc.status === "REVIEW" ? (
                            <button
                              className="secondary"
                              onClick={() => setReview(doc)}
                            >
                              مراجعة
                            </button>
                          ) : (
                            <a
                              className="quiet"
                              href={`/v1/me/documents/${doc.id}/image`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              الصورة
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </section>
                  <DocumentUpload run={run} saving={saving} />
                </div>
              </>
            ))}
          {page === "emergency" && (
            <>
              <SectionTitle
                title="بطاقة الطوارئ"
                detail="تحكّم في الملخص اللي يظهر عند مسح البطاقة."
              />
              <EmergencySettings card={card} run={run} />
            </>
          )}
          {page === "membership" && (
            <>
              <SectionTitle title="عضوية الشركة" />
              <section className="panel">
                <h2>عضوية الشركة</h2>
                <p>
                  {user.membership
                    ? `عضوية نشطة في ${user.membership.company?.portalLabel || user.membership.company?.name || "شركتك"}.`
                    : "حسابك الشخصي متاح. لو عندك دعوة شركة، استخدم الكود اللي استلمته."}
                </p>
                {user.membership && <button className="secondary" onClick={() => navigate("emergency")}>بطاقتي · QR</button>}
                {user.membership?.company?.supportEmail && (
                  <p>
                    <a
                      className="quiet"
                      href={`mailto:${user.membership.company.supportEmail}`}
                    >
                      التواصل مع دعم الشركة
                    </a>
                  </p>
                )}
                <InviteForm
                  run={async (action) => {
                    await run(action);
                    api("/me").then(setUser).catch(setError);
                  }}
                />
              </section>
            </>
          )}
        </>
      )}
    </WorkspaceShell>
  );
}

const route = location.pathname.replace(/\/$/, "") || "/";
const Root = { "/": Portal, "/login": AccessPage, "/e": EmergencyPage }[route];
createRoot(document.getElementById("root")).render(Root ? <Root /> : <PublicInformation page={route} Brand={Brand} />);
