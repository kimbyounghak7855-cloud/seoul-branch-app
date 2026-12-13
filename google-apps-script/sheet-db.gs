// ============================================================
// sheet-db.gs — 비공개 구글 시트를 앱의 데이터 저장소로 쓰기 위한 스크립트
//
// 앱 → 이 스크립트(구글 계정 확인) → 비공개 시트
// 시트는 공유하지 않아도 됩니다. 이 스크립트가 배포한 사람의 권한으로 읽고 씁니다.
//
// 탭: 방문기록 / 사용자 / 병원명단 / 주간보고 (setup을 실행하면 자동으로 만들어집니다)
//
// [설치 방법] 자세한 순서는 README.md "구글 시트를 저장소로 쓰기" 참고
// 1) 새 구글 시트를 만들고 "확장 프로그램 > Apps Script"에 이 파일 내용을 붙여넣기
// 2) 아래 GOOGLE_CLIENT_ID 채우기
// 3) 함수 목록에서 setup을 골라 한 번 실행하고 권한 승인 (실행한 사람이 관리자가 됩니다)
// 4) 배포 > 새 배포 > 웹 앱 / 실행 계정: 나 / 액세스 권한: 모든 사용자
//    ("모든 사용자"여도 사용자 탭에서 승인된 구글 계정만 데이터를 볼 수 있습니다)
// 5) 웹 앱 주소를 앱의 js/config.js SHEET_DB_URL에 넣기
// 코드를 고친 뒤에는 "새 배포"가 아니라 "배포 관리 > 수정 > 새 버전"이어야 주소가 유지됩니다.
// ============================================================

const GOOGLE_CLIENT_ID = "577744775488-k86iejc3kg4dbuoa64vtak6nr7jh5fhn.apps.googleusercontent.com";

const SESSION_DAYS = 30;
const MAX_PENDING_USERS = 30; // 모르는 사람이 가입 신청을 무한히 쌓지 못하게 막는 한도

const VISITS = "방문기록";
const USERS = "사용자";
const HOSPITALS = "병원명단";
const REPORT = "주간보고";

// 시트에서 열 순서를 바꾸거나 열을 추가해도 되지만, 아래 열 이름은 바꾸면 안 됩니다.
const COLUMNS = {
  [VISITS]: [
    "방문일시", "작성자", "병원", "업체", "지역", "결과", "방문 내용", "다음 방문 예정일",
    "작성자 이메일", "등록일시", "수정일시", "삭제", "방문번호", "병원번호",
  ],
  [USERS]: ["이메일", "이름", "권한", "등록일시"],
  [HOSPITALS]: [
    "id", "region", "competitor", "hospitalName", "bizRegNo", "ceo", "address",
    "phone1", "phone2", "contractStart", "contractEnd", "endMonth", "contractTerms",
  ],
};

const ROLE_LABELS = { admin: "관리자", member: "직원", pending: "대기" };

// 아래 두 목록은 앱의 js/visit-stats.js와 같아야 합니다.
const OUTCOMES = ["전환", "협의중", "재방문 예정", "거절", "부재"];
const VENDORS = [
  { label: "서울그린", prefix: "서울그린" },
  { label: "다솜환경산업", prefix: "다솜" },
  { label: "예닮환경", prefix: "예닮" },
  { label: "미소환경", prefix: "미소환경" },
];
const NO_OUTCOME = "미입력";

// ---------- 처음 한 번 실행 ----------

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.setSpreadsheetTimeZone("Asia/Seoul");
  const props = PropertiesService.getScriptProperties();
  props.setProperty("SPREADSHEET_ID", ss.getId());
  if (!props.getProperty("SESSION_SECRET")) {
    props.setProperty("SESSION_SECRET", Utilities.getUuid() + Utilities.getUuid());
  }
  Object.keys(COLUMNS).forEach((name) => {
    if (ss.getSheetByName(name)) return;
    const sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, COLUMNS[name].length).setValues([COLUMNS[name]]);
    sheet.setFrozenRows(1);
  });

  const email = Session.getEffectiveUser().getEmail().toLowerCase();
  const users = readTable(USERS);
  if (!users.rows.some((r) => users.get(r, "이메일").toLowerCase() === email)) {
    appendRows(users, [{ "이메일": email, "이름": email.split("@")[0], "권한": ROLE_LABELS.admin, "등록일시": nowText() }]);
  }

  // 주가 바뀌어도 주간보고가 맞도록 매일 새벽 다시 만듭니다.
  if (!ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === "rebuildReport")) {
    ScriptApp.newTrigger("rebuildReport").timeBased().everyDays(1).atHour(5).create();
  }
  rebuildReport();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu("영업지도").addItem("주간보고 새로 만들기", "rebuildReport").addToUi();
}

// ---------- 앱 요청 처리 ----------

function doGet() {
  return ContentService.createTextOutput("서울지점 영업지도 저장소가 동작 중입니다.");
}

function doPost(e) {
  let result;
  try {
    const req = JSON.parse(e.postData.contents);
    result = { ok: true, data: handle(req) };
  } catch (err) {
    if (!err.code) console.error(err);
    result = { ok: false, code: err.code || "server", error: err.message || String(err) };
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function handle(req) {
  if (req.action === "login") return withLock(() => login(req.idToken));

  const user = requireUser(req.session);
  switch (req.action) {
    case "me":
      return { user };
    case "listVisits":
      return { user, visits: listVisits() };
    case "saveVisits":
      return { results: withLock(() => saveVisits(user, req.items)) };
    case "listHospitals":
      return { hospitals: listHospitals() };
  }

  if (user.role !== "admin") throw apiError("forbidden", "관리자만 할 수 있습니다.");
  switch (req.action) {
    case "listUsers":
      return { users: listUsers() };
    case "setUserRole":
      return withLock(() => setUserRole(user, req.email, req.role));
    case "removeUser":
      return withLock(() => removeUser(user, req.email));
    case "replaceHospitals":
      return withLock(() => replaceHospitals(req.hospitals));
  }
  throw apiError("invalid", "알 수 없는 요청입니다.");
}

function apiError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const result = fn();
    SpreadsheetApp.flush();
    return result;
  } finally {
    lock.releaseLock();
  }
}

// ---------- 로그인 ----------

function login(idToken) {
  if (!GOOGLE_CLIENT_ID) throw apiError("server", "스크립트에 GOOGLE_CLIENT_ID가 설정되지 않았습니다.");
  const res = UrlFetchApp.fetch(
    "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(idToken || "")),
    { muteHttpExceptions: true }
  );
  const info = res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : {};
  const validIssuer = info.iss === "accounts.google.com" || info.iss === "https://accounts.google.com";
  if (
    info.aud !== GOOGLE_CLIENT_ID || !validIssuer || String(info.email_verified) !== "true" ||
    !info.email || !(Number(info.exp) * 1000 > Date.now())
  ) {
    throw apiError("auth", "구글 로그인을 확인하지 못했습니다. 다시 로그인해주세요.");
  }

  const email = info.email.toLowerCase();
  let user = findUser(email);
  if (!user) {
    const users = readTable(USERS);
    const pending = users.rows.filter((r) => roleFromLabel(users.get(r, "권한")) === "pending").length;
    if (pending >= MAX_PENDING_USERS) throw apiError("pending", "가입 신청이 많아 접수할 수 없습니다. 관리자에게 문의하세요.");
    const name = String(info.name || email.split("@")[0]).slice(0, 50);
    appendRows(users, [{ "이메일": email, "이름": name, "권한": ROLE_LABELS.pending, "등록일시": nowText() }]);
    user = { email, name, role: "pending" };
  }
  if (user.role === "pending") {
    throw apiError("pending", "가입 신청이 접수되었습니다. 관리자가 승인하면 이용할 수 있습니다.");
  }
  return { session: createSession(email), user };
}

function createSession(email) {
  const body = Utilities.base64EncodeWebSafe(
    JSON.stringify({ email, exp: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000 })
  );
  return body + "." + sign(body);
}

function sign(text) {
  const secret = PropertiesService.getScriptProperties().getProperty("SESSION_SECRET");
  if (!secret) throw apiError("server", "setup을 먼저 실행해주세요.");
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret));
}

// 요청마다 사용자 탭을 다시 확인하므로, 권한을 빼면 바로 막힙니다.
function requireUser(session) {
  const parts = String(session || "").split(".");
  const loginAgain = apiError("auth", "로그인이 만료되었거나 권한이 없습니다. 다시 로그인해주세요.");
  if (parts.length !== 2 || sign(parts[0]) !== parts[1]) throw loginAgain;
  const body = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
  if (!(body.exp > Date.now())) throw loginAgain;
  const user = findUser(body.email);
  if (!user || user.role === "pending") throw loginAgain;
  return user;
}

// ---------- 사용자 ----------

function roleFromLabel(label) {
  return Object.keys(ROLE_LABELS).find((role) => ROLE_LABELS[role] === label) || "pending";
}

function listUsers() {
  const t = readTable(USERS);
  return t.rows
    .map((r) => ({
      email: t.get(r, "이메일").toLowerCase(),
      name: t.get(r, "이름"),
      role: roleFromLabel(t.get(r, "권한")),
    }))
    .filter((u) => u.email);
}

function findUser(email) {
  return listUsers().find((u) => u.email === email) || null;
}

function findUserRow(t, me, email) {
  const target = String(email || "").toLowerCase();
  if (target === me.email) throw apiError("invalid", "본인 권한은 앱에서 바꿀 수 없습니다.");
  const row = t.rows.find((r) => t.get(r, "이메일").toLowerCase() === target);
  if (!row) throw apiError("invalid", "사용자를 찾지 못했습니다.");
  return row;
}

function setUserRole(me, email, role) {
  if (role !== "admin" && role !== "member") throw apiError("invalid", "알 수 없는 권한입니다.");
  const t = readTable(USERS);
  updateRow(t, findUserRow(t, me, email), { "권한": ROLE_LABELS[role] });
  return {};
}

function removeUser(me, email) {
  const t = readTable(USERS);
  t.sheet.deleteRow(findUserRow(t, me, email).number);
  return {};
}

// ---------- 방문기록 ----------

function visitFromRow(t, r) {
  const at = parseTime(t.get(r, "방문일시"));
  return {
    id: t.get(r, "방문번호"),
    branchId: t.get(r, "병원번호"),
    branchName: t.get(r, "병원"),
    checkIn: at ? at.toISOString() : null,
    outcome: t.get(r, "결과"),
    note: t.get(r, "방문 내용"),
    nextVisit: t.get(r, "다음 방문 예정일").slice(0, 10),
    competitorName: t.get(r, "업체"),
    competitorRegion: t.get(r, "지역"),
    createdBy: t.get(r, "작성자"),
    createdByEmail: t.get(r, "작성자 이메일").toLowerCase(),
  };
}

function listVisits() {
  const t = readTable(VISITS);
  return t.rows.filter((r) => t.get(r, "방문번호") && !t.get(r, "삭제")).map((r) => visitFromRow(t, r));
}

// items: [{ op: "save", visit } 또는 { op: "delete", id }]
// 방문번호는 앱이 정해서 보내므로, 통신 오류로 같은 기록이 두 번 와도 한 줄만 남습니다.
function saveVisits(user, items) {
  if (!Array.isArray(items) || items.length > 100) throw apiError("invalid", "한 번에 100건까지 저장할 수 있습니다.");
  const t = readTable(VISITS);
  const rowById = new Map(t.rows.map((r) => [t.get(r, "방문번호"), r]));
  const added = new Map();

  const results = items.map((item) => {
    const id = String((item.op === "delete" ? item.id : item.visit && item.visit.id) || "");
    try {
      if (!/^[\w-]{6,80}$/.test(id)) throw apiError("invalid", "방문번호가 올바르지 않습니다.");
      const row = rowById.get(id);
      if (row && user.role !== "admin" && t.get(row, "작성자 이메일").toLowerCase() !== user.email) {
        throw apiError("forbidden", "본인이 작성한 기록만 고칠 수 있습니다.");
      }
      if (item.op === "delete") {
        added.delete(id);
        if (row && !t.get(row, "삭제")) updateRow(t, row, { "삭제": "삭제", "수정일시": nowText() });
        return { id, ok: true, visit: null };
      }
      if (row && t.get(row, "삭제")) return { id, ok: true, visit: null };

      const fields = visitFields(item.visit);
      if (row) {
        updateRow(t, row, Object.assign(fields, { "수정일시": nowText() }));
        return { id, ok: true, visit: visitFromRow(t, row) };
      }
      // 작성자는 앱이 보낸 값이 아니라 로그인한 계정으로 기록합니다.
      Object.assign(fields, {
        "방문번호": id, "작성자": user.name, "작성자 이메일": user.email, "등록일시": nowText(), "수정일시": nowText(),
      });
      added.set(id, fields);
      return { id, ok: true, visit: visitFromRow(t, newRow(t, fields)) };
    } catch (err) {
      if (!err.code) throw err;
      return { id, ok: false, code: err.code, error: err.message };
    }
  });

  appendRows(t, Array.from(added.values()));
  SpreadsheetApp.flush();
  try {
    rebuildReport();
  } catch (err) {
    console.error("주간보고 갱신 실패", err); // 보고 탭 문제로 방문 기록 저장까지 실패하면 안 됩니다.
  }
  return results;
}

function visitFields(v) {
  const at = new Date(v.checkIn);
  if (!v.checkIn || isNaN(at)) throw apiError("invalid", "방문일시가 올바르지 않습니다.");
  if (!v.branchId || !v.branchName) throw apiError("invalid", "병원 정보가 없습니다.");
  if (v.outcome && OUTCOMES.indexOf(v.outcome) < 0) throw apiError("invalid", "알 수 없는 방문 결과입니다.");
  if (v.nextVisit && !/^\d{4}-\d{2}-\d{2}$/.test(v.nextVisit)) throw apiError("invalid", "다음 방문 예정일이 올바르지 않습니다.");
  if (String(v.note || "").length > 5000) throw apiError("invalid", "방문 내용은 5,000자까지 쓸 수 있습니다.");
  const text = (s) => String(s || "").slice(0, 300);
  return {
    "방문일시": timeText(at),
    "병원": text(v.branchName),
    "병원번호": text(v.branchId),
    "업체": text(v.competitorName),
    "지역": text(v.competitorRegion),
    "결과": text(v.outcome),
    "방문 내용": String(v.note || ""),
    "다음 방문 예정일": text(v.nextVisit),
  };
}

// ---------- 병원명단 ----------

function listHospitals() {
  const t = readTable(HOSPITALS);
  return t.rows
    .filter((r) => t.get(r, "id"))
    .map((r) => {
      const h = {};
      COLUMNS[HOSPITALS].forEach((c) => (h[c] = t.get(r, c)));
      return h;
    });
}

// 올린 명단으로 전체를 바꿉니다. 새 명단을 먼저 쓰고 남는 줄을 지워, 중간에 실패해도 비지 않게 합니다.
function replaceHospitals(hospitals) {
  if (!Array.isArray(hospitals) || !hospitals.length) throw apiError("invalid", "명단이 비어 있습니다.");
  const ids = new Set(hospitals.map((h) => h && h.id));
  if (ids.size !== hospitals.length || ids.has(undefined) || ids.has("") || ids.has(null)) {
    throw apiError("invalid", "명단에 id가 없거나 겹치는 병원이 있습니다.");
  }
  if (hospitals.some((h) => !h.hospitalName)) throw apiError("invalid", "병원명이 없는 줄이 있습니다.");
  const t = readTable(HOSPITALS);
  const oldCount = t.rows.length;
  t.rows = [];
  appendRows(t, hospitals);
  if (oldCount > hospitals.length) {
    t.sheet.getRange(hospitals.length + 2, 1, oldCount - hospitals.length, t.header.length).clearContent();
  }
  return { count: hospitals.length };
}

// ---------- 주간보고 ----------
// 세는 기준은 앱의 js/visit-stats.js와 같습니다.

function rebuildReport() {
  const visits = listVisits();
  const today = timeText(new Date()).slice(0, 10);
  const monday = mondayOf(today);
  const rows = [["이탈업체 방문 주간보고", "", "만든 시각", nowText()], []];
  addReportSection(rows, "이번 주", visits, monday, addDays(monday, 6));
  addReportSection(rows, "지난주", visits, addDays(monday, -7), addDays(monday, -1));
  rows.push(["전환율 = 전환 병원 수 ÷ 방문 병원 수 (같은 병원은 1곳으로 계산)"]);

  const width = Math.max.apply(null, rows.map((r) => r.length));
  const values = rows.map((r) => r.concat(new Array(width - r.length).fill("")).map(toCell));
  const ss = spreadsheet();
  const sheet = ss.getSheetByName(REPORT) || ss.insertSheet(REPORT);
  sheet.clearContents();
  sheet.getRange(1, 1, values.length, width).setValues(values);
}

function addReportSection(rows, title, visits, from, to) {
  const stats = computeStats(visits, from, to);
  rows.push([`${title} (${from} ~ ${to})`]);
  [["업체", stats.vendors], ["지역", stats.regions], ["담당자", stats.staff]].forEach(([label, buckets]) => {
    rows.push([label, "방문 건수", "방문 병원"].concat(OUTCOMES, NO_OUTCOME, "전환율"));
    buckets.concat(stats.total).forEach((b) => rows.push(reportCells(b)));
    rows.push([]);
  });
  if (stats.otherVisits) rows.push([`이탈업체 4곳 외 병원 방문 ${stats.otherVisits}건은 제외했습니다.`], []);
}

function reportCells(b) {
  const hospitals = b.hospitals.size;
  return [b.label, b.visits, hospitals].concat(
    OUTCOMES.map((o) => b.outcomes[o]),
    b.outcomes[NO_OUTCOME],
    hospitals ? ((b.converted.size / hospitals) * 100).toFixed(1) + "%" : "-"
  );
}

function computeStats(visits, from, to) {
  const bucket = (label) => {
    const outcomes = {};
    OUTCOMES.concat(NO_OUTCOME).forEach((o) => (outcomes[o] = 0));
    return { label, visits: 0, outcomes, hospitals: new Set(), converted: new Set() };
  };
  const vendors = new Map(VENDORS.map((v) => [v.label, bucket(v.label)]));
  const regions = new Map();
  const staff = new Map();
  const total = bucket("합계");
  let otherVisits = 0;

  visits.forEach((v) => {
    if (!v.checkIn) return;
    const day = timeText(new Date(v.checkIn)).slice(0, 10);
    if (day < from || day > to) return;
    const vendor = VENDORS.find((x) => v.competitorName.trim().indexOf(x.prefix) === 0);
    if (!vendor) {
      otherVisits++;
      return;
    }
    const region = v.competitorRegion || "지역 미상";
    const person = v.createdByEmail || v.createdBy;
    if (!regions.has(region)) regions.set(region, bucket(region));
    if (!staff.has(person)) staff.set(person, bucket(v.createdBy || "작성자 미상"));
    const outcome = OUTCOMES.indexOf(v.outcome) >= 0 ? v.outcome : NO_OUTCOME;
    [vendors.get(vendor.label), regions.get(region), staff.get(person), total].forEach((b) => {
      b.visits++;
      b.outcomes[outcome]++;
      b.hospitals.add(v.branchId);
      if (outcome === "전환") b.converted.add(v.branchId);
    });
  });
  const sorted = (map) =>
    Array.from(map.values()).sort((a, b) => b.visits - a.visits || a.label.localeCompare(b.label, "ko"));
  return { vendors: Array.from(vendors.values()), regions: sorted(regions), staff: sorted(staff), total, otherVisits };
}

// ---------- 날짜 (모두 한국 시간) ----------

function timeText(date) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function nowText() {
  return timeText(new Date());
}

function parseTime(text) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(text);
  const d = m && new Date(`${m[1]}T${m[2] || "00:00"}:00+09:00`);
  return d && !isNaN(d) ? d : null;
}

function addDays(day, n) {
  return new Date(Date.parse(day + "T00:00:00Z") + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function mondayOf(day) {
  return addDays(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7));
}

// ---------- 시트 읽기·쓰기 ----------

function spreadsheet() {
  const id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID");
  if (!id) throw apiError("server", "setup을 먼저 실행해주세요.");
  return SpreadsheetApp.openById(id);
}

function readTable(name) {
  const sheet = spreadsheet().getSheetByName(name);
  if (!sheet) throw apiError("server", `시트에 "${name}" 탭이 없습니다.`);
  const values = sheet.getDataRange().getValues();
  const header = values[0].map((h) => String(h).trim());
  const missing = COLUMNS[name].filter((c) => header.indexOf(c) < 0);
  if (missing.length) throw apiError("server", `"${name}" 탭에서 열을 찾지 못했습니다: ${missing.join(", ")}`);
  const index = {};
  header.forEach((h, i) => (index[h] = i));
  return {
    sheet,
    header,
    index,
    rows: values.slice(1).map((cells, i) => ({ number: i + 2, cells })),
    get: (row, column) => {
      const v = row.cells[index[column]];
      if (v instanceof Date) return timeText(v); // 시트에서 날짜를 직접 고쳐 쓴 경우
      return v == null ? "" : String(v).trim();
    },
  };
}

// 글자는 앞에 '를 붙여 저장합니다. 수식(=...)으로 실행되거나 전화번호·날짜가 바뀌는 것을 막으며,
// 시트 화면과 읽은 값에는 '가 보이지 않습니다.
function toCell(v) {
  if (v == null || v === "") return "";
  return typeof v === "string" ? "'" + v : v;
}

function newRow(t, fields) {
  return { cells: t.header.map((h) => (fields[h] == null ? "" : fields[h])) };
}

function updateRow(t, row, fields) {
  Object.keys(fields).forEach((c) => {
    row.cells[t.index[c]] = fields[c];
    t.sheet.getRange(row.number, t.index[c] + 1).setValue(toCell(fields[c]));
  });
}

function appendRows(t, list) {
  if (!list.length) return;
  const values = list.map((fields) => newRow(t, fields).cells.map(toCell));
  const start = t.rows.length + 2;
  const short = start + values.length - 1 - t.sheet.getMaxRows();
  if (short > 0) t.sheet.insertRowsAfter(t.sheet.getMaxRows(), short);
  t.sheet.getRange(start, 1, values.length, t.header.length).setValues(values);
}
