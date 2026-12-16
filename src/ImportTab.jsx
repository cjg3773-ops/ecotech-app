import { useState, useEffect, useRef, useMemo } from "react";
import { db } from "./firebase";
import { collection, onSnapshot, doc, setDoc, deleteDoc, serverTimestamp, writeBatch } from "firebase/firestore";
import "./ImportTab.css";

// 수입 관리: 에코테크·에코파밍 수입 건(계약, 결제, 선적·입항, 통관, 비용, 예상 원가)
// Firestore 컬렉션 "importShipments" 에 수입 건 1건 = 문서 1개로 저장합니다.
const COL = "importShipments";
const COMPANIES = ["에코테크", "에코파밍"];
const STAGES = ["계약", "선적 대기", "선적", "입항", "통관", "입고 완료"];
const PAYTYPES = ["T/T 선금", "T/T 잔금", "T/T 유산스", "유산스 L/C", "At sight L/C", "D/P·D/A", "기타"];
const DEFAULT_DOCS = ["계약서(SC/PI)", "Commercial Invoice", "Packing List", "B/L (Surrender)", "원산지증명(FTA)", "성분분석서(COA)", "D/O", "수입신고필증"];
const DEFAULT_COSTS = ["통관수수료", "D/O·부두사용료", "하역비", "내륙운송비"];

const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return isFinite(n) ? n : 0; };
const fmt = (n, d = 0) => (isFinite(n) ? n.toLocaleString("ko-KR", { maximumFractionDigits: d, minimumFractionDigits: d }) : "-");
const todayStr = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function addDays(s, n) {
  if (!s || !n) return "";
  const d = new Date(s + "T00:00:00Z");
  if (isNaN(d)) return "";
  d.setUTCDate(d.getUTCDate() + Number(n));
  return d.toISOString().slice(0, 10);
}
function dday(s) {
  if (!s) return null;
  return Math.round((new Date(s + "T00:00:00Z") - new Date(todayStr() + "T00:00:00Z")) / 864e5);
}
const payDue = (p) => p.due || (p.base && p.days ? addDays(p.base, p.days) : "");
const clone = (o) => JSON.parse(JSON.stringify(o || {}));
function setPath(obj, path, val) {
  const ks = path.split(".");
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) {
    const k = ks[i];
    if (o[k] == null) o[k] = /^\d+$/.test(ks[i + 1]) ? [] : {};
    o = o[k];
  }
  o[ks[ks.length - 1]] = val;
}
function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

// 예상 원가: 과세가격(신고 전엔 계약금액×예상환율+보험료) + 관세 + 부대비용. 부가세는 매입세액 공제라 제외.
function calcCost(r) {
  const c = r.customs || {};
  const fx = num(c.fx) || num(r.fxPlan);
  const cifKrw = num(c.cifKrw) || num(r.amount) * fx + num(r.extraInsKrw);
  const duty = num(c.duty) || (cifKrw * num(c.dutyRate)) / 100;
  const vat = num(c.vat) || (cifKrw + duty) * 0.1;
  const lines = r.costs || [];
  const costSum = lines.reduce((a, l) => a + num(l.amount), 0);
  const missing = lines.filter((l) => l.amount === "" || l.amount == null).map((l) => l.name);
  const total = cifKrw + duty + costSum;
  const kg = num(r.qty) * (r.unit === "kg" ? 1 : 1000);
  return { fx, cifKrw, duty, vat, costSum, total, perKg: kg ? total / kg : 0, perTon: kg ? (total / kg) * 1000 : 0, missing };
}

function importEvents(rows) {
  const out = [];
  rows.forEach((r) => {
    const name = `${r.item || "품목 미입력"}${r.sample ? " (예시)" : ""}`;
    (r.payments || []).forEach((p) => {
      const d = payDue(p);
      if (!d) return;
      const usance = /유산스/.test(p.type || "");
      out.push({ date: d, kind: usance ? "usance" : "pay", label: usance ? "유산스 결제" : "결제",
        text: `${name} · ${p.type || ""} ${p.amount ? (r.currency || "USD") + " " + fmt(num(p.amount), 2) : ""}`, sub: r.company, id: r.id, done: !!p.paid });
    });
    const s = r.schedule || {};
    if (s.etd) out.push({ date: s.etd, kind: "arr", label: "선적", text: `${name} · ${(r.vessel && r.vessel.name) || ""}`, sub: r.company, id: r.id, done: ["선적", "입항", "통관", "입고 완료"].includes(r.stage) });
    if (s.eta) out.push({ date: s.eta, kind: "arr", label: "입항", text: `${name} · ${(r.vessel && r.vessel.pod) || ""}`, sub: r.company, id: r.id, done: ["입항", "통관", "입고 완료"].includes(r.stage) });
    const c = r.customs || {};
    if (c.vatDue) out.push({ date: c.vatDue, kind: "vat", label: "부가세 납부", text: `${name} · ${fmt(num(c.vat))}원`, sub: r.company, id: r.id, done: false });
  });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// 메일 자동입력(tools/mail-sync)이 남긴 확인 거리
const reviewCount = (r) => (r.mailReview || []).length + (r.needsReview ? 1 : 0);
const showVal = (v) => (v === true ? "완료" : v === false ? "미완료" : v === "" || v == null ? "(비어 있음)" : String(v));
function addPreview(x) {
  try {
    const o = JSON.parse(x.proposed);
    return [o.type || o.name, o.amount && `금액 ${o.amount}`, o.due && `결제일 ${o.due}`, o.memo].filter(Boolean).join(" · ");
  } catch {
    return String(x.proposed);
  }
}

function newShipment(company) {
  return {
    company, item: "", qty: "", unit: "MT", seller: "", currency: "USD", amount: "", stage: "계약",
    payments: [{ type: "T/T 선금", pct: "", amount: "", base: "", days: "", due: "", paid: false, note: "" }],
    schedule: {}, vessel: {}, customs: {},
    docs: DEFAULT_DOCS.map((n) => ({ name: n, done: false })),
    costs: DEFAULT_COSTS.map((n) => ({ name: n, amount: "", memo: "" })),
  };
}

function sortRows(list) {
  return [...list].sort((a, b) =>
    (a.sample ? 1 : 0) - (b.sample ? 1 : 0) ||
    String((b.schedule && b.schedule.eta) || b.contractDate || "").localeCompare(String((a.schedule && a.schedule.eta) || a.contractDate || ""))
  );
}

export default function ImportTab({ user, isAdmin, isMobile }) {
  const [rows, setRows] = useState({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [sel, setSel] = useState(null);
  const [view, setView] = useState("list");
  const [co, setCo] = useState("all");
  const [confirmDel, setConfirmDel] = useState(false);
  const [newDoc, setNewDoc] = useState("");
  const [importMsg, setImportMsg] = useState("");
  const timers = useRef({});
  const dirty = useRef({});
  const rowsRef = useRef({});
  const fileRef = useRef();

  useEffect(() => {
    const unsub = onSnapshot(
      collection(db, COL),
      (snap) => {
        const next = {};
        snap.docs.forEach((d) => { next[d.id] = { ...d.data(), id: d.id }; });
        // 입력 중이라 아직 저장 전인 건은 화면의 값을 유지
        Object.keys(dirty.current).forEach((id) => { if (rowsRef.current[id]) next[id] = rowsRef.current[id]; });
        rowsRef.current = next;
        setRows(next);
        setLoaded(true);
      },
      (err) => {
        setLoaded(true);
        setError(err.code === "permission-denied"
          ? "수입 관리 데이터를 읽을 권한이 없어요. 관리자에게 Firestore 보안 규칙에 importShipments 컬렉션을 추가해 달라고 요청해 주세요."
          : "수입 관리 데이터를 불러오지 못했어요: " + err.message);
      }
    );
    const t = timers.current;
    return () => { unsub(); Object.values(t).forEach(clearTimeout); };
  }, []);

  const save = (id) => {
    clearTimeout(timers.current[id]);
    dirty.current[id] = true;
    timers.current[id] = setTimeout(async () => {
      delete timers.current[id];
      const r = rowsRef.current[id];
      if (!r) { delete dirty.current[id]; return; }
      const data = clone(r);
      delete data.id;
      try {
        await setDoc(doc(db, COL, id), { ...data, updatedAt: serverTimestamp(), updatedBy: user.displayName || user.email || "" });
        setError("");
      } catch (e) {
        setError(e.code === "permission-denied" ? "저장할 권한이 없어요. 관리자에게 Firestore 보안 규칙 확인을 요청해 주세요." : "저장하지 못했어요. 잠시 뒤 다시 입력해 주세요.");
      } finally {
        if (!timers.current[id]) delete dirty.current[id];
      }
    }, 600);
  };

  const mutate = (fn) => {
    const id = curId;
    if (!id || !rowsRef.current[id]) return;
    const r = clone(rowsRef.current[id]);
    fn(r);
    r.id = id;
    if (!(r.docs && r.docs.length)) r.docs = DEFAULT_DOCS.map((n) => ({ name: n, done: false }));
    const next = { ...rowsRef.current, [id]: r };
    rowsRef.current = next;
    setRows(next);
    save(id);
  };
  const setField = (path, val) => mutate((r) => {
    if (path.startsWith("docs.") && !(r.docs && r.docs.length)) r.docs = DEFAULT_DOCS.map((n) => ({ name: n, done: false }));
    setPath(r, path, val);
  });

  const addShipment = async () => {
    const id = doc(collection(db, COL)).id;
    const r = { ...newShipment(co === "에코파밍" ? "에코파밍" : "에코테크"), id };
    const next = { ...rowsRef.current, [id]: r };
    rowsRef.current = next;
    setRows(next);
    setSel(id);
    setView("list");
    save(id);
  };
  const removeShipment = async () => {
    const id = curId;
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    delete dirty.current[id];
    try {
      await deleteDoc(doc(db, COL, id));
      setSel(null);
      setConfirmDel(false);
    } catch {
      setError("지우지 못했어요. 권한을 확인해 주세요.");
    }
  };

  // 관리자 전용: 기존 수입 관리 화면에서 내보낸 JSON 파일을 한 번에 가져오기
  const importFile = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const list = Array.isArray(parsed) ? parsed : parsed.shipments;
      if (!Array.isArray(list) || !list.length) throw new Error("수입 건 목록이 없어요");
      const existing = list.filter((s) => s.id && rowsRef.current[s.id]).length;
      if (!window.confirm(`${list.length}건을 가져올까요?${existing ? ` 이 중 ${existing}건은 같은 번호가 이미 있어 덮어씁니다.` : ""}`)) return;
      const batch = writeBatch(db);
      list.forEach((s) => {
        const data = clone(s);
        const id = data.id ? String(data.id).replace(/\//g, "-") : doc(collection(db, COL)).id;
        delete data.id;
        batch.set(doc(db, COL, id), { ...data, updatedAt: serverTimestamp(), updatedBy: user.displayName || user.email || "" });
      });
      await batch.commit();
      setImportMsg(`${list.length}건을 가져왔어요.`);
    } catch (err) {
      setImportMsg("가져오지 못했어요: " + (err.code === "permission-denied" ? "저장 권한이 없어요" : err.message));
    }
  };

  const all = useMemo(() => Object.values(rows), [rows]);
  const visible = useMemo(() => sortRows(all.filter((r) => co === "all" || r.company === co)), [all, co]);
  // PC 화면에서는 아무것도 고르지 않았으면 첫 건을 보여줌
  const curId = rows[sel] ? sel : (!isMobile && visible.length ? visible[0].id : null);
  const selRow = curId ? rows[curId] : null;

  const events = useMemo(() => importEvents(visible), [visible]);

  const pick = (id) => { setSel(id); setView("list"); setConfirmDel(false); };

  // --- form helpers ---
  const F = ({ p, label, type = "text", numeric }) => (
    <label className="imp-f">{label}
      <input type={type} className={numeric ? "imp-num" : ""} value={getPath(selRow, p) ?? ""} onChange={(e) => setField(p, e.target.value)} />
    </label>
  );
  const S = ({ p, label, opts }) => (
    <label className="imp-f">{label}
      <select value={getPath(selRow, p) ?? opts[0]} onChange={(e) => setField(p, e.target.value)}>
        {opts.map((o) => <option key={o}>{o}</option>)}
      </select>
    </label>
  );

  const applyReview = (i, accept) => mutate((x) => {
    const it = (x.mailReview || [])[i];
    if (!it) return;
    if (accept) {
      if (it.kind === "add") {
        try { (x[it.path] = x[it.path] || []).push(JSON.parse(it.proposed)); } catch { /* 읽을 수 없는 제안은 버림 */ }
      } else {
        setPath(x, it.path, it.proposed);
      }
    }
    x.mailReview.splice(i, 1);
  });

  const undoChange = (i) => mutate((x) => {
    const c = (x.mailChanges || [])[i];
    if (!c) return;
    setPath(x, c.path, c.from);
    x.mailChanges.splice(i, 1);
  });

  const renderMail = (r) => {
    const rv = r.mailReview || [];
    const log = r.mailLog || [];
    const ch = r.mailChanges || [];
    if (!rv.length && !r.needsReview && !log.length && !ch.length) return null;
    return (
      <section className="imp-blk imp-mail"><h3>메일 자동입력</h3>
        {r.needsReview && (
          <div className="imp-flex imp-mailnew">
            <span>메일을 보고 새로 만든 수입 건이에요. 내용을 확인해 주세요.</span>
            <button className="imp-btn imp-small imp-primary" onClick={() => setField("needsReview", false)}>확인 완료</button>
          </div>
        )}
        {rv.length > 0 && <div className="imp-hint" style={{ margin: "6px 0" }}>이미 값이 있어 그대로 두고, 메일에 다르게 적힌 내용이에요. 맞는 것만 반영해 주세요.</div>}
        {rv.map((x, i) => (
          <div key={i} className="imp-rv">
            <div>
              <b>{x.label || x.path}</b>{" "}
              {x.kind === "add"
                ? <span>새 줄: {addPreview(x)}</span>
                : <span><span className="imp-old">{showVal(x.current)}</span> → <span className="imp-new">{showVal(x.proposed)}</span></span>}
              <div className="imp-mute" style={{ fontSize: 12 }}>{x.date} · {x.subject}</div>
            </div>
            <div className="imp-flex">
              <button className="imp-btn imp-small imp-primary" onClick={() => applyReview(i, true)}>반영</button>
              <button className="imp-btn imp-small" onClick={() => applyReview(i, false)}>무시</button>
            </div>
          </div>
        ))}
        {ch.length > 0 && (
          <details style={{ marginTop: 8 }}>
            <summary className="imp-mute">후속 메일로 자동으로 바뀐 내용 {ch.length}건</summary>
            {ch.map((c, i) => ({ c, i })).reverse().map(({ c, i }) => (
              <div key={i} className="imp-rv">
                <div>
                  <b>{c.label || c.path}</b> <span className="imp-old">{showVal(c.from)}</span> → <span className="imp-new">{showVal(c.to)}</span>
                  <div className="imp-mute" style={{ fontSize: 12 }}>{c.date} · {c.subject}</div>
                </div>
                <button className="imp-btn imp-small" onClick={() => undoChange(i)}>되돌리기</button>
              </div>
            ))}
          </details>
        )}
        {log.length > 0 && (
          <details style={{ marginTop: 8 }}>
            <summary className="imp-mute">메일 기록 {log.length}건</summary>
            {[...log].reverse().map((l, i) => (
              <div key={i} className="imp-mute" style={{ fontSize: 12, padding: "3px 0" }}>{l.date} · {l.subject} — {l.result}</div>
            ))}
          </details>
        )}
      </section>
    );
  };

  const renderDetail = () => {
    if (!selRow) return <div className="imp-empty">왼쪽에서 수입 건을 고르세요.</div>;
    const r = selRow;
    const k = calcCost(r);
    const pays = r.payments || [];
    const costs = r.costs || [];
    const docs = r.docs && r.docs.length ? r.docs : DEFAULT_DOCS.map((n) => ({ name: n, done: false }));
    return (
      <div className="imp-detail">
        {isMobile && <button className="imp-btn imp-small" onClick={() => setSel(null)} style={{ marginBottom: 10 }}>‹ 목록</button>}
        <div className="imp-dhead">
          <div>
            <h2>{r.item || "(품목 미입력)"}</h2>
            <div className="imp-mute">
              {r.company} · {r.seller || "공급사 미입력"} {r.sample && <span className="imp-chip imp-sample">예시 데이터</span>}
              {r.updatedBy && <> · 마지막 수정 {r.updatedBy}</>}
            </div>
          </div>
          <button className="imp-btn imp-danger imp-small" onClick={() => setConfirmDel(true)}>삭제</button>
        </div>
        {confirmDel && (
          <div className="imp-confirm">이 수입 건을 지울까요? 다른 직원 화면에서도 사라지고 되돌릴 수 없어요.{" "}
            <button className="imp-btn imp-danger imp-small" onClick={removeShipment}>지우기</button>{" "}
            <button className="imp-btn imp-small" onClick={() => setConfirmDel(false)}>취소</button>
          </div>
        )}
        {r.note && <div className="imp-hint" style={{ marginBottom: 8 }}>{r.note}</div>}
        {renderMail(r)}

        <section className="imp-blk"><h3>계약</h3><div className="imp-grid">
          {S({ p: "company", label: "회사", opts: COMPANIES })}
          {F({ p: "item", label: "품목" })}
          {F({ p: "seller", label: "공급사" })}
          {F({ p: "contractNo", label: "계약번호(SC/PI)" })}
          {F({ p: "contractDate", label: "계약일", type: "date" })}
          {F({ p: "incoterm", label: "인코텀즈" })}
          {F({ p: "qty", label: "수량", numeric: true })}
          {S({ p: "unit", label: "단위", opts: ["MT", "kg"] })}
          {F({ p: "currency", label: "결제통화" })}
          {F({ p: "unitPrice", label: "단가", numeric: true })}
          {F({ p: "amount", label: "계약금액", numeric: true })}
          {S({ p: "stage", label: "진행 단계", opts: STAGES })}
        </div></section>

        <section className="imp-blk"><h3>결제 (T/T · 유산스 · L/C)</h3>
          <div className="imp-scroll"><table className="imp-table"><thead><tr>
            <th>구분</th><th className="r">비율 %</th><th className="r">금액</th><th>기준일</th><th className="r">일수</th><th>결제일</th><th>완료</th><th></th>
          </tr></thead><tbody>
            {pays.map((p, i) => (
              <PayRow key={i} p={p} i={i} setField={setField} onDel={() => mutate((x) => x.payments.splice(i, 1))} />
            ))}
          </tbody></table></div>
          <div className="imp-flex" style={{ marginTop: 8 }}>
            <button className="imp-btn imp-small" onClick={() => mutate((x) => { (x.payments = x.payments || []).push({ type: "T/T 잔금", pct: "", amount: "", base: "", days: "", due: "", paid: false, note: "" }); })}>+ 결제 추가</button>
            <span className="imp-hint">유산스는 기준일(B/L일 등)과 일수를 넣으면 결제일이 자동으로 계산돼요.</span>
          </div>
        </section>

        <section className="imp-blk"><h3>선적·입항</h3><div className="imp-grid">
          {F({ p: "vessel.name", label: "선박명" })}
          {F({ p: "vessel.voyage", label: "항차" })}
          {F({ p: "vessel.pol", label: "선적항" })}
          {F({ p: "vessel.pod", label: "도착항" })}
          {F({ p: "vessel.bl", label: "B/L 번호" })}
          {F({ p: "vessel.container", label: "컨테이너" })}
          {F({ p: "schedule.etd", label: "선적일(ETD)", type: "date" })}
          {F({ p: "schedule.eta", label: "입항일(ETA)", type: "date" })}
          {F({ p: "schedule.clearance", label: "통관(수리)일", type: "date" })}
          {F({ p: "schedule.warehouse", label: "입고일", type: "date" })}
        </div></section>

        <section className="imp-blk"><h3>통관</h3><div className="imp-grid">
          {F({ p: "customs.declNo", label: "수입신고번호" })}
          {F({ p: "customs.hs", label: "HS 코드" })}
          {F({ p: "customs.fta", label: "FTA·원산지" })}
          {F({ p: "customs.dutyRate", label: "관세율 %", numeric: true })}
          {F({ p: "customs.fx", label: "적용환율", numeric: true })}
          {F({ p: "customs.cifKrw", label: "과세가격(원)", numeric: true })}
          {F({ p: "customs.duty", label: "관세(원)", numeric: true })}
          {F({ p: "customs.vat", label: "부가세(원)", numeric: true })}
          {F({ p: "customs.vatDue", label: "부가세 납부기한", type: "date" })}
          {F({ p: "customs.broker", label: "관세사" })}
        </div>
          <h3 style={{ marginTop: 14 }}>통관 필요 서류</h3>
          <div className="imp-docs">
            {docs.map((d, i) => (
              <label key={i}><input type="checkbox" checked={!!d.done} onChange={(e) => setField(`docs.${i}.done`, e.target.checked)} />{d.name}</label>
            ))}
          </div>
          <div className="imp-flex" style={{ marginTop: 8 }}>
            <input value={newDoc} onChange={(e) => setNewDoc(e.target.value)} placeholder="서류 추가 (예: 양수양도계약서)" style={{ maxWidth: 260 }} />
            <button className="imp-btn imp-small" onClick={() => { const v = newDoc.trim(); if (!v) return; mutate((x) => { x.docs.push({ name: v, done: false }); }); setNewDoc(""); }}>추가</button>
          </div>
        </section>

        <section className="imp-blk"><h3>비용 (원, 부가세 제외)</h3>
          <div className="imp-scroll"><table className="imp-table"><thead><tr><th>항목</th><th className="r">금액(원)</th><th>메모</th><th></th></tr></thead><tbody>
            {costs.map((l, i) => (
              <tr key={i}>
                <td><input value={l.name || ""} onChange={(e) => setField(`costs.${i}.name`, e.target.value)} /></td>
                <td><input className="imp-num" value={l.amount ?? ""} placeholder="미입력" onChange={(e) => setField(`costs.${i}.amount`, e.target.value)} /></td>
                <td><input value={l.memo || ""} onChange={(e) => setField(`costs.${i}.memo`, e.target.value)} /></td>
                <td><button className="imp-btn imp-small" onClick={() => mutate((x) => x.costs.splice(i, 1))}>×</button></td>
              </tr>
            ))}
          </tbody></table></div>
          <div className="imp-flex" style={{ marginTop: 8 }}>
            <button className="imp-btn imp-small" onClick={() => mutate((x) => { (x.costs = x.costs || []).push({ name: "새 비용", amount: "", memo: "" }); })}>+ 비용 추가</button>
            <span className="imp-hint">하역비·내륙운송비처럼 나중에 나오는 비용을 넣으면 아래 예상 원가가 바로 바뀌어요.</span>
          </div>
        </section>

        <section className="imp-blk"><h3>예상 원가</h3>
          <div className="imp-grid" style={{ marginBottom: 8 }}>
            {F({ p: "fxPlan", label: "예상 환율 (신고 전)", numeric: true })}
            {F({ p: "extraInsKrw", label: "보험료(원, CFR일 때)", numeric: true })}
          </div>
          <div className="imp-sum">
            <div className="imp-kpi"><div className="k">물품가(과세가격)</div><div className="v">{fmt(k.cifKrw)}</div></div>
            <div className="imp-kpi"><div className="k">관세</div><div className="v">{fmt(k.duty)}</div></div>
            <div className="imp-kpi"><div className="k">부대비용 합계</div><div className="v">{fmt(k.costSum)}</div></div>
            <div className="imp-kpi"><div className="k">총 원가 (VAT 제외)</div><div className="v">{fmt(k.total)}</div></div>
            <div className="imp-kpi main"><div className="k">kg당 원가</div><div className="v">{fmt(k.perKg, 1)}원</div></div>
            <div className="imp-kpi main"><div className="k">톤당 원가</div><div className="v">{fmt(k.perTon)}원</div></div>
          </div>
          <div className="imp-hint">
            적용 환율 {k.fx ? fmt(k.fx, 2) : "미입력"} · 부가세 {fmt(k.vat)}원은 매입세액 공제 대상이라 원가에서 뺐어요.
            {k.missing.length > 0 && <b style={{ color: "#b45309" }}> 아직 금액이 없는 비용: {k.missing.join(", ")}</b>}
          </div>
        </section>
      </div>
    );
  };

  const renderTimeline = () => {
    const t = todayStr();
    const up = events.filter((e) => e.date >= t);
    const past = events.filter((e) => e.date < t).reverse();
    const Item = ({ e }) => {
      const d = dday(e.date);
      const cls = d < 0 ? "over" : d <= 7 ? "soon" : "later";
      const dl = d === 0 ? "오늘" : d > 0 ? `D-${d}` : `${-d}일 지남`;
      return (
        <div className={"imp-tli" + (e.done ? " imp-paid" : "")} onClick={() => pick(e.id)}>
          <div className="d">{e.date}</div>
          <div className={"imp-kind " + e.kind}>{e.label}</div>
          <div>{e.text}<div className="imp-mute" style={{ fontSize: 12 }}>{e.sub}{e.done ? " · 완료" : ""}</div></div>
          <div className={"dd " + cls}>{dl}</div>
        </div>
      );
    };
    return (
      <div className="imp-card">
        {events.length === 0 && <div className="imp-empty">결제일이나 입항일이 들어간 수입 건이 없어요.</div>}
        {up.length > 0 && <div><h3 className="imp-tlh">다가오는 일정</h3>{up.map((e, i) => <Item key={"u" + i} e={e} />)}</div>}
        {past.length > 0 && <div><h3 className="imp-tlh">지난 일정</h3>{past.map((e, i) => <Item key={"p" + i} e={e} />)}</div>}
      </div>
    );
  };

  const showList = !isMobile || !selRow;

  return (
    <div className="imp">
      <div className="imp-top">
        <div className="imp-seg">
          <button className={view === "list" ? "on" : ""} onClick={() => setView("list")}>수입 건</button>
          <button className={view === "timeline" ? "on" : ""} onClick={() => setView("timeline")}>일정·결제 타임라인</button>
        </div>
        <div className="imp-seg">
          {["all", ...COMPANIES].map((c) => (
            <button key={c} className={co === c ? "on" : ""} onClick={() => setCo(c)}>{c === "all" ? "전체" : c}</button>
          ))}
        </div>
        {isAdmin && (
          <div className="imp-seg" style={{ marginLeft: "auto" }}>
            <button onClick={() => fileRef.current.click()} title="관리자 전용">데이터 가져오기</button>
            <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: "none" }} onChange={importFile} />
          </div>
        )}
      </div>
      {importMsg && <div className="imp-notice">{importMsg}</div>}
      {error && <div className="imp-notice imp-err">{error}</div>}
      {!loaded && <div className="imp-empty">데이터를 불러오는 중…</div>}

      {loaded && view === "list" && (
        <div className="imp-layout">
          {showList && (
            <div className="imp-card">
              <div className="imp-listhead">
                <b>{visible.length}건</b>
                {visible.some((r) => reviewCount(r) > 0) && (
                  <span className="imp-chip imp-review">확인 필요 {visible.filter((r) => reviewCount(r) > 0).length}건</span>
                )}
                <button className="imp-btn imp-primary imp-small" onClick={addShipment}>+ 새 수입 건</button>
              </div>
              {visible.length === 0 && <div className="imp-empty">아직 수입 건이 없어요.</div>}
              {visible.map((r) => {
                const k = calcCost(r);
                const eta = (r.schedule && r.schedule.eta) || "";
                return (
                  <div key={r.id} className={"imp-row" + (curId === r.id ? " sel" : "")} onClick={() => pick(r.id)}>
                    <div>
                      <div className="t">{r.item || "(품목 미입력)"} {r.qty ? `· ${fmt(num(r.qty))}${r.unit || "MT"}` : ""}</div>
                      <div className="s">{r.seller || "공급사 미입력"}{eta ? ` · 입항 ${eta}` : ""}</div>
                    </div>
                    <div className="imp-stage">
                      <span className="imp-chip">{r.company}</span>{r.sample && <> <span className="imp-chip imp-sample">예시</span></>}
                      {reviewCount(r) > 0 && <> <span className="imp-chip imp-review">확인 {reviewCount(r)}</span></>}
                      <div style={{ marginTop: 4 }}>{r.stage}</div>
                      {k.perKg > 0 && <div className="imp-mono">{fmt(k.perKg, 1)}원/kg</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {(!isMobile || selRow) && <div className="imp-card">{renderDetail()}</div>}
        </div>
      )}
      {loaded && view === "timeline" && renderTimeline()}
    </div>
  );
}

function PayRow({ p, i, setField, onDel }) {
  const auto = payDue(p);
  return (
    <>
      <tr className={p.paid ? "imp-paid" : ""}>
        <td><select value={p.type || PAYTYPES[0]} onChange={(e) => setField(`payments.${i}.type`, e.target.value)}>{PAYTYPES.map((o) => <option key={o}>{o}</option>)}</select></td>
        <td><input className="imp-num" style={{ width: 60 }} value={p.pct || ""} onChange={(e) => setField(`payments.${i}.pct`, e.target.value)} /></td>
        <td><input className="imp-num" value={p.amount || ""} onChange={(e) => setField(`payments.${i}.amount`, e.target.value)} /></td>
        <td><input type="date" value={p.base || ""} title="유산스: B/L일 등 기준일" onChange={(e) => setField(`payments.${i}.base`, e.target.value)} /></td>
        <td><input className="imp-num" style={{ width: 56 }} value={p.days || ""} title="유산스 일수" onChange={(e) => setField(`payments.${i}.days`, e.target.value)} /></td>
        <td>
          <input type="date" value={p.due || ""} onChange={(e) => setField(`payments.${i}.due`, e.target.value)} />
          {!p.due && auto && <div className="imp-hint">자동 {auto}</div>}
        </td>
        <td><input type="checkbox" checked={!!p.paid} onChange={(e) => setField(`payments.${i}.paid`, e.target.checked)} style={{ width: "auto" }} /></td>
        <td><button className="imp-btn imp-small" onClick={onDel}>×</button></td>
      </tr>
      <tr><td colSpan={8}><input value={p.note || ""} placeholder="메모 (예: copy B/L 받은 뒤 송금)" onChange={(e) => setField(`payments.${i}.note`, e.target.value)} /></td></tr>
    </>
  );
}
