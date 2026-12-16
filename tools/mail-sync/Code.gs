/**
 * 수입 메일 → 수입 관리 자동 입력 (Google Apps Script)
 *
 * 이 스크립트는 "수입 메일 대기열" 구글 시트에 붙여서 씁니다.
 * - 시트의 [메일대기열] 탭에 정기 실행(Claude)이 메일 1통당 1줄씩 뽑은 내용(JSON)을 적습니다.
 * - 이 스크립트가 10분마다 '대기' 줄을 읽어 Firestore 의 importShipments 에 반영합니다.
 * - 대표님 구글 계정으로 실행되므로 비밀번호나 키를 어디에도 저장하지 않습니다.
 *
 * 반영 원칙
 * - 비어 있는 칸만 채웁니다. 이미 값이 있는데 메일 값이 다르면 덮어쓰지 않고
 *   그 수입 건의 "메일 변경 제안(mailReview)"에 넣어 앱에서 반영/무시를 고르게 합니다.
 * - 진행 단계는 앞으로만 옮깁니다.
 * - 확실도가 '높음'이 아닌 줄은 빈 칸도 채우지 않고 모두 변경 제안으로 둡니다.
 * - 어느 수입 건인지 둘 이상 겹치면 아무것도 쓰지 않고 '검토필요'로 남깁니다.
 * - 새 수입 건은 '확인 필요' 표시를 달아 만듭니다.
 */

var CONFIG = {
  projectId: "ecotech-app-e697d",
  collection: "importShipments",
  queueSheet: "메일대기열",
  casesSheet: "현재수입건",
  maxPerRun: 30,
  updatedBy: "메일 자동입력",
};

var QUEUE_HEADER = ["메일ID", "스레드ID", "받은시각", "제목", "확실도", "데이터(JSON)", "상태", "결과", "처리시각", "수입건ID"];
var CASES_HEADER = ["수입건ID", "회사", "품목", "수량", "단위", "공급사", "계약번호", "B/L", "입항일(ETA)", "진행 단계", "메일 스레드ID"];

var STAGES = ["계약", "선적 대기", "선적", "입항", "통관", "입고 완료"];
var COMPANIES = ["에코테크", "에코파밍"];
var DEFAULT_DOCS = ["계약서(SC/PI)", "Commercial Invoice", "Packing List", "B/L (Surrender)", "원산지증명(FTA)", "성분분석서(COA)", "D/O", "수입신고필증"];
var DEFAULT_COSTS = ["통관수수료", "D/O·부두사용료", "하역비", "내륙운송비"];

// 메일에서 채울 수 있는 칸(이 밖의 칸은 무시)
var TOP_FIELDS = ["company", "item", "seller", "contractNo", "contractDate", "incoterm", "qty", "unit", "currency", "unitPrice", "amount", "stage", "fxPlan"];
var SUB_FIELDS = {
  vessel: ["name", "voyage", "pol", "pod", "bl", "container"],
  schedule: ["etd", "eta", "clearance", "warehouse"],
  customs: ["declNo", "hs", "fta", "dutyRate", "fx", "cifKrw", "duty", "vat", "vatDue", "broker"],
};
var LABELS = {
  company: "회사", item: "품목", seller: "공급사", contractNo: "계약번호", contractDate: "계약일", incoterm: "인코텀즈",
  qty: "수량", unit: "단위", currency: "결제통화", unitPrice: "단가", amount: "계약금액", stage: "진행 단계", fxPlan: "예상 환율",
  "vessel.name": "선박명", "vessel.voyage": "항차", "vessel.pol": "선적항", "vessel.pod": "도착항", "vessel.bl": "B/L 번호", "vessel.container": "컨테이너",
  "schedule.etd": "선적일(ETD)", "schedule.eta": "입항일(ETA)", "schedule.clearance": "통관(수리)일", "schedule.warehouse": "입고일",
  "customs.declNo": "수입신고번호", "customs.hs": "HS 코드", "customs.fta": "FTA·원산지", "customs.dutyRate": "관세율 %", "customs.fx": "적용환율",
  "customs.cifKrw": "과세가격(원)", "customs.duty": "관세(원)", "customs.vat": "부가세(원)", "customs.vatDue": "부가세 납부기한", "customs.broker": "관세사",
  pct: "비율 %", base: "기준일", days: "일수", due: "결제일", note: "메모",
};
// 확실한 후속 메일이면 이미 값이 있어도 새 값으로 바꾸는 칸(일정·선박·통관·결제일·비용 금액).
// 바꾼 내용은 mailChanges 에 이전 값과 함께 남겨 앱에서 되돌릴 수 있습니다.
// 그 밖의 칸(회사, 품목, 공급사, 계약번호, 수량, 금액, 통화, B/L 등)은 다르면 변경 제안으로만 둡니다.
var AUTO_UPDATE = /^(schedule\.|vessel\.(name|voyage|pol|pod|container)$|customs\.|payments\.\d+\.(base|days|due|note)$|costs\.\d+\.amount$)/;
var PAY_FIELDS = ["type", "pct", "amount", "base", "days", "due", "paid", "note"];

/* ===================== 설치 · 실행 ===================== */

/** 처음 한 번 실행: 탭과 머리글을 만들고 10분마다 도는 실행을 켭니다. */
function setup() {
  var ss = SpreadsheetApp.getActive();
  ensureSheet_(ss, CONFIG.queueSheet, QUEUE_HEADER);
  ensureSheet_(ss, CONFIG.casesSheet, CASES_HEADER);
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "syncQueue") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("syncQueue").timeBased().everyMinutes(10).create();
  syncQueue();
  Logger.log("설치 완료. 이 시트 주소를 Claude 에게 알려 주세요: " + ss.getUrl());
}

/** 자동 반영을 멈춥니다. */
function stopSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "syncQueue") ScriptApp.deleteTrigger(t);
  });
}

/** 10분마다 실행: '대기' 줄을 Firestore 에 반영하고 [현재수입건] 탭을 새로 씁니다. */
function syncQueue() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var ss = SpreadsheetApp.getActive();
    var q = ensureSheet_(ss, CONFIG.queueSheet, QUEUE_HEADER);
    var docs = fsList_();
    var last = q.getLastRow();
    if (last >= 2) {
      var values = q.getRange(2, 1, last - 1, QUEUE_HEADER.length).getValues();
      var done = 0;
      for (var i = 0; i < values.length && done < CONFIG.maxPerRun; i++) {
        var status = String(values[i][6] || "").trim();
        if (status !== "" && status !== "대기") continue;
        if (!String(values[i][5] || "").trim()) continue;
        var row = i + 2;
        var res;
        try {
          res = processRow_(values[i], docs);
        } catch (e) {
          res = { status: "오류", message: String(e && e.message || e).slice(0, 300), id: "" };
        }
        q.getRange(row, 7, 1, 4).setValues([[res.status, res.message, new Date(), res.id || ""]]);
        done++;
      }
    }
    writeCases_(ss, fsList_());
  } finally {
    lock.releaseLock();
  }
}

function processRow_(v, docs) {
  var meta = {
    msgId: String(v[0] || "").trim(),
    threadId: String(v[1] || "").trim(),
    date: v[2] instanceof Date ? Utilities.formatDate(v[2], "Asia/Seoul", "yyyy-MM-dd HH:mm") : String(v[2] || ""),
    subject: String(v[3] || "").slice(0, 200),
    confidence: String(v[4] || "").trim(),
  };
  var patch;
  try {
    patch = JSON.parse(String(v[5]));
  } catch (e) {
    return { status: "오류", message: "데이터(JSON)를 읽지 못했어요", id: "" };
  }
  var plan = planPatch(docs, patch, meta);
  if (plan.action === "skip" || plan.action === "review") {
    return { status: plan.action === "skip" ? "건너뜀" : "검토필요", message: plan.message, id: plan.id || "" };
  }
  var target = plan.action === "create" ? null : findDoc_(docs, plan.id);
  fsCommit_(plan.id, plan.fields, target ? target.updateTime : null);
  // 같은 실행 안의 다음 줄이 방금 쓴 내용을 보도록 목록을 다시 읽습니다.
  var fresh = fsList_();
  docs.length = 0;
  Array.prototype.push.apply(docs, fresh);
  return { status: plan.reviewCount ? "반영(제안 " + plan.reviewCount + "건)" : "반영", message: plan.message, id: plan.id };
}

/* ===================== 반영 규칙 (순수 함수) ===================== */

function isEmpty_(v) { return v === undefined || v === null || String(v).trim() === ""; }
function normKey_(s) { return String(s || "").toUpperCase().replace(/[^0-9A-Z]/g, ""); }
function normVal_(v) {
  var s = String(v == null ? "" : v).trim();
  var n = s.replace(/,/g, "");
  if (/^-?\d+(\.\d+)?$/.test(n)) return String(parseFloat(n));
  return s.replace(/\s+/g, " ").toUpperCase();
}
function normName_(s) { return String(s || "").replace(/[\s·・/().\-]/g, "").toUpperCase(); }
function clone_(o) { return JSON.parse(JSON.stringify(o == null ? {} : o)); }
function cleanScalar_(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return isFinite(v) ? String(v) : "";
  if (v === null || v === undefined) return "";
  return String(v).trim().slice(0, 300);
}

/** 이 메일이 어느 수입 건인지 찾습니다. 결과: {ids:[...], by:"..."} */
function findMatches(docs, patch, meta) {
  var m = patch.match || {};
  var set = patch.set || {};
  if (m.id) {
    var d = findDoc_(docs, String(m.id));
    if (d) return { ids: [d.id], by: "지정된 수입건ID" };
  }
  var tries = [
    ["메일 스레드", function (x) { return meta.threadId && (x.data.mailThreads || []).indexOf(meta.threadId) >= 0; }],
    ["B/L 번호", keyMatcher_(m.bl || (set.vessel && set.vessel.bl), function (x) { return x.data.vessel && x.data.vessel.bl; })],
    ["계약번호", keyMatcher_(m.contractNo || set.contractNo, function (x) { return x.data.contractNo; })],
  ];
  for (var i = 0; i < tries.length; i++) {
    if (!tries[i][1]) continue;
    var ids = docs.filter(tries[i][1]).map(function (x) { return x.id; });
    if (ids.length) return { ids: ids, by: tries[i][0] };
  }
  return { ids: [], by: "" };
}
function keyMatcher_(want, getter) {
  var k = normKey_(want);
  if (k.length < 5) return null;
  return function (x) { return normKey_(getter(x)) === k; };
}
function findDoc_(docs, id) {
  for (var i = 0; i < docs.length; i++) if (docs[i].id === id) return docs[i];
  return null;
}

/**
 * 반영 계획을 세웁니다. Firestore 에 쓰지 않습니다.
 * 결과: {action:"create"|"update"|"review"|"skip", id, fields:{바뀐 최상위 칸}, reviewCount, message}
 */
function planPatch(docs, patch, meta) {
  if (!patch || typeof patch !== "object") return { action: "review", message: "데이터가 비어 있어요" };
  if (patch.skip) return { action: "skip", message: String(patch.skip).slice(0, 200) };
  var sure = meta.confidence === "높음";
  var found = findMatches(docs, patch, meta);
  if (found.ids.length > 1) {
    return { action: "review", message: found.by + "(으)로 여러 건이 겹쳐요: " + found.ids.join(", ") };
  }
  var set = patch.set || {};
  var cands = ((patch.match || {}).candidates || []).map(String).filter(function (c) { return findDoc_(docs, c); });
  if (!found.ids.length && cands.length) {
    return { action: "review", message: "어느 수입 건인지 확실하지 않아요. 후보: " + cands.join(", ") };
  }
  if (!found.ids.length) {
    var company = cleanScalar_(set.company);
    var item = cleanScalar_(set.item);
    if (COMPANIES.indexOf(company) < 0 || !item) {
      return { action: "review", message: "맞는 수입 건이 없고, 새로 만들기엔 회사·품목이 부족해요" };
    }
    var id = "mail-" + normKey_(meta.msgId || meta.threadId || Date.now()).toLowerCase().slice(0, 24);
    if (findDoc_(docs, id)) return { action: "skip", message: "이미 이 메일로 만든 건이 있어요", id: id };
    var base = newShipment_(company);
    var r0 = mergeInto_(base, patch, meta, true);
    base.source = "mail";
    base.needsReview = true;
    base.mailThreads = meta.threadId ? [meta.threadId] : [];
    base.note = "메일에서 자동으로 만든 건이에요. 내용을 확인해 주세요.";
    addLog_(base, meta, "새 건 생성");
    return { action: "create", id: id, fields: base, reviewCount: 0, message: "새 수입 건을 만들었어요 (" + item + ")" + (r0.filled ? ", " + r0.filled + "칸 채움" : "") };
  }
  var doc = findDoc_(docs, found.ids[0]);
  var cur = clone_(doc.data);
  if ((cur.mailLog || []).some(function (l) { return l.msgId && l.msgId === meta.msgId; })) {
    return { action: "skip", id: doc.id, message: "이미 반영한 메일이에요" };
  }
  var before = JSON.stringify(cur);
  var r = mergeInto_(cur, patch, meta, sure, true);
  if (meta.threadId) {
    cur.mailThreads = cur.mailThreads || [];
    if (cur.mailThreads.indexOf(meta.threadId) < 0) cur.mailThreads.push(meta.threadId);
  }
  addLog_(cur, meta, r.summary);
  var fields = {};
  Object.keys(cur).forEach(function (k) {
    if (k === "updatedAt" || k === "updatedBy") return;
    if (JSON.stringify(cur[k]) !== JSON.stringify(doc.data[k])) fields[k] = cur[k];
  });
  if (JSON.stringify(cur) === before) return { action: "skip", id: doc.id, message: "바뀐 내용이 없어요" };
  return {
    action: "update", id: doc.id, fields: fields, reviewCount: r.review,
    message: found.by + "(으)로 찾음 · " + r.summary,
  };
}

function newShipment_(company) {
  return {
    company: company, item: "", qty: "", unit: "MT", seller: "", currency: "USD", amount: "", stage: "계약",
    payments: [], schedule: {}, vessel: {}, customs: {},
    docs: DEFAULT_DOCS.map(function (n) { return { name: n, done: false }; }),
    costs: DEFAULT_COSTS.map(function (n) { return { name: n, amount: "", memo: "" }; }),
  };
}

function addLog_(r, meta, result) {
  r.mailLog = r.mailLog || [];
  r.mailLog.push({ msgId: meta.msgId, threadId: meta.threadId, date: meta.date, subject: meta.subject, result: String(result || "").slice(0, 200) });
  if (r.mailLog.length > 60) r.mailLog = r.mailLog.slice(-60);
}

/** cur 를 직접 고칩니다. fill=false 면 빈 칸도 채우지 않고 제안으로만 남깁니다. */
function mergeInto_(cur, patch, meta, fill, followUp) {
  var set = patch.set || {};
  var out = { filled: 0, review: 0, added: 0, changed: [] };
  var changes = cur.mailChanges || [];
  var reviews = cur.mailReview || [];
  var from = { subject: meta.subject, date: meta.date, msgId: meta.msgId };

  function propose(path, label, current, value, kind) {
    var dup = reviews.some(function (x) { return x.path === path && normVal_(x.proposed) === normVal_(value); });
    if (dup) return;
    reviews.push({ kind: kind || "set", path: path, label: label, current: current === undefined ? "" : current, proposed: value, subject: from.subject, date: from.date, msgId: from.msgId });
    out.review++;
  }
  function apply(obj, key, path, label, raw) {
    var value = cleanScalar_(raw);
    if (isEmpty_(value)) return;
    var curV = obj[key];
    if (key === "stage" && path === "stage") {
      if (STAGES.indexOf(value) < 0) return;
      var a = STAGES.indexOf(curV), b = STAGES.indexOf(value);
      if (b <= a) return;
      if (fill) { obj[key] = value; out.filled++; } else propose(path, label, curV, value);
      return;
    }
    if (key === "company" && COMPANIES.indexOf(value) < 0) return;
    if (isEmpty_(curV)) {
      if (fill) { obj[key] = value; out.filled++; } else propose(path, label, curV, value);
    } else if (normVal_(curV) !== normVal_(value)) {
      if (fill && followUp && AUTO_UPDATE.test(path)) {
        obj[key] = value;
        reviews = reviews.filter(function (x) { return x.path !== path; });
        changes.push({ path: path, label: label, from: curV, to: value, date: from.date, subject: from.subject, msgId: from.msgId });
        out.changed.push(label + " " + curV + "→" + value);
      } else {
        propose(path, label, curV, value);
      }
    }
  }

  TOP_FIELDS.forEach(function (k) { if (k in set) apply(cur, k, k, LABELS[k] || k, set[k]); });
  Object.keys(SUB_FIELDS).forEach(function (g) {
    var src = set[g];
    if (!src || typeof src !== "object") return;
    cur[g] = cur[g] && typeof cur[g] === "object" ? cur[g] : {};
    SUB_FIELDS[g].forEach(function (k) { if (k in src) apply(cur[g], k, g + "." + k, LABELS[g + "." + k] || k, src[k]); });
  });

  // 결제: 같은 구분(type)이 있으면 그 줄을 채우고, 없으면 새 줄을 더합니다.
  (patch.payments || []).forEach(function (p) {
    if (!p || isEmpty_(p.type)) return;
    cur.payments = cur.payments || [];
    var type = cleanScalar_(p.type);
    var idx = -1;
    cur.payments.forEach(function (x, i) {
      if (idx >= 0 || normName_(x.type) !== normName_(type)) return;
      if (!isEmpty_(p.amount) && !isEmpty_(x.amount) && normVal_(x.amount) !== normVal_(p.amount) && countType_(cur.payments, type) > 1) return;
      idx = i;
    });
    if (idx < 0) {
      var line = { type: type, pct: "", amount: "", base: "", days: "", due: "", paid: false, note: "" };
      PAY_FIELDS.forEach(function (k) { if (k in p) line[k] = k === "paid" ? !!p[k] : cleanScalar_(p[k]); });
      if (fill) { cur.payments.push(line); out.added++; } else propose("payments", "결제 추가", "", JSON.stringify(line), "add");
      return;
    }
    PAY_FIELDS.forEach(function (k) {
      if (!(k in p) || k === "type") return;
      if (k === "paid") {
        if (p.paid === true && !cur.payments[idx].paid) { if (fill) { cur.payments[idx].paid = true; out.filled++; } else propose("payments." + idx + ".paid", type + " 완료", false, true); }
        return;
      }
      apply(cur.payments[idx], k, "payments." + idx + "." + k, type + " " + (k === "amount" ? "금액" : LABELS[k] || k), p[k]);
    });
  });

  // 비용: 이름이 같은 줄을 채우고, 없으면 새 줄을 더합니다.
  (patch.costs || []).forEach(function (c) {
    if (!c || isEmpty_(c.name)) return;
    cur.costs = cur.costs || [];
    var name = cleanScalar_(c.name);
    var idx = -1;
    cur.costs.forEach(function (x, i) { if (idx < 0 && normName_(x.name) === normName_(name)) idx = i; });
    var memo = cleanScalar_(c.memo) || ("메일 " + (from.date || "").slice(0, 10));
    if (idx < 0) {
      var line = { name: name, amount: cleanScalar_(c.amount).replace(/,/g, ""), memo: memo };
      if (fill) { cur.costs.push(line); out.added++; } else propose("costs", "비용 추가", "", JSON.stringify(line), "add");
      return;
    }
    var before = cur.costs[idx].amount;
    apply(cur.costs[idx], "amount", "costs." + idx + ".amount", name + " 금액", cleanScalar_(c.amount).replace(/,/g, ""));
    if (isEmpty_(before) && !isEmpty_(cur.costs[idx].amount) && isEmpty_(cur.costs[idx].memo)) cur.costs[idx].memo = memo;
  });

  // 서류: 받은 서류에 체크합니다(체크를 푸는 일은 없음).
  (patch.docsDone || []).forEach(function (n) {
    var name = cleanScalar_(n);
    if (!name) return;
    cur.docs = cur.docs && cur.docs.length ? cur.docs : DEFAULT_DOCS.map(function (x) { return { name: x, done: false }; });
    var idx = -1;
    cur.docs.forEach(function (x, i) { if (idx < 0 && normName_(x.name) === normName_(name)) idx = i; });
    if (idx < 0) { cur.docs.push({ name: name, done: true }); out.added++; }
    else if (!cur.docs[idx].done) { cur.docs[idx].done = true; out.filled++; }
  });

  if (reviews.length) cur.mailReview = reviews.slice(-40);
  if (changes.length) cur.mailChanges = changes.slice(-60);
  var parts = [];
  if (out.filled) parts.push(out.filled + "칸 채움");
  if (out.changed.length) parts.push("바뀜: " + out.changed.join(", "));
  if (out.added) parts.push(out.added + "줄 추가");
  if (out.review) parts.push("변경 제안 " + out.review + "건");
  out.summary = parts.length ? parts.join(", ") : "새로 채울 내용 없음";
  return out;
}
function countType_(list, type) {
  return list.filter(function (x) { return normName_(x.type) === normName_(type); }).length;
}

/* ===================== 시트 ===================== */

function ensureSheet_(ss, name, header) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

function writeCases_(ss, docs) {
  var sh = ensureSheet_(ss, CONFIG.casesSheet, CASES_HEADER);
  var rows = docs.filter(function (d) { return !d.data.sample; }).map(function (d) {
    var x = d.data;
    return [d.id, x.company || "", x.item || "", x.qty || "", x.unit || "", x.seller || "", x.contractNo || "",
      (x.vessel && x.vessel.bl) || "", (x.schedule && x.schedule.eta) || "", x.stage || "", (x.mailThreads || []).join(" ")];
  });
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, CASES_HEADER.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, CASES_HEADER.length).setValues(rows);
}

/* ===================== Firestore (REST, 대표님 구글 로그인으로) ===================== */

function fsBase_() {
  return "https://firestore.googleapis.com/v1/projects/" + CONFIG.projectId + "/databases/(default)/documents";
}
function fsFetch_(url, method, body) {
  var res = UrlFetchApp.fetch(url, {
    method: method || "get",
    contentType: "application/json",
    payload: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken(), "X-Goog-User-Project": CONFIG.projectId },
    muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code >= 300) throw new Error("Firestore " + code + ": " + text.slice(0, 200));
  return text ? JSON.parse(text) : {};
}

/** importShipments 전체를 읽습니다. [{id, data, updateTime}] */
function fsList_() {
  var out = [];
  var token = "";
  do {
    var url = fsBase_() + "/" + CONFIG.collection + "?pageSize=300" + (token ? "&pageToken=" + encodeURIComponent(token) : "");
    var j = fsFetch_(url, "get");
    (j.documents || []).forEach(function (d) {
      out.push({ id: d.name.split("/").pop(), data: fromFields(d.fields || {}), updateTime: d.updateTime });
    });
    token = j.nextPageToken || "";
  } while (token);
  return out;
}

/** 바뀐 최상위 칸만 씁니다. updateTime 이 다르면(그 사이 누가 고쳤으면) 실패하고 다음 실행 때 다시 합니다. */
function fsCommit_(id, fields, updateTime) {
  var name = "projects/" + CONFIG.projectId + "/databases/(default)/documents/" + CONFIG.collection + "/" + id;
  var data = clone_(fields);
  data.updatedBy = CONFIG.updatedBy;
  var write = {
    update: { name: name, fields: toFields(data) },
    updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
    currentDocument: updateTime ? { updateTime: updateTime } : { exists: false },
  };
  if (updateTime) write.updateMask = { fieldPaths: Object.keys(data) };
  fsFetch_("https://firestore.googleapis.com/v1/projects/" + CONFIG.projectId + "/databases/(default)/documents:commit", "post", { writes: [write] });
}

function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  if (v && v.__ts) return { timestampValue: v.__ts };
  if (typeof v === "object") return { mapValue: { fields: toFields(v) } };
  return { stringValue: String(v) };
}
function toFields(o) {
  var f = {};
  Object.keys(o).forEach(function (k) { f[k] = toValue(o[k]); });
  return f;
}
function fromValue(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return { __ts: v.timestampValue };
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromValue);
  if ("mapValue" in v) return fromFields(v.mapValue.fields || {});
  return null;
}
function fromFields(f) {
  var o = {};
  Object.keys(f).forEach(function (k) { o[k] = fromValue(f[k]); });
  return o;
}
