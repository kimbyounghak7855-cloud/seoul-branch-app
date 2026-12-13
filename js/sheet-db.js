// ============================================================
// sheet-db.js — 구글 시트 저장소(google-apps-script/sheet-db.gs)와의 통신
//
// 방문 기록은 먼저 이 기기의 "보낼 목록"에 넣고 시트로 보냅니다. 인터넷이 끊겨도
// 기록이 남고, 연결되면 자동으로 다시 보냅니다. 방문번호를 앱이 정하므로 같은 기록을
// 여러 번 보내도 시트에는 한 줄만 남습니다.
// js/config.js의 SHEET_DB_URL과 GOOGLE_CLIENT_ID가 모두 있을 때만 사용합니다.
// ============================================================

const DB_URL = window.APP_CONFIG.SHEET_DB_URL;
const LS_SESSION = "sba_sheet_session"; // { session, user }
const LS_CACHE = "sba_sheet_visits"; // 마지막으로 받은 전체 방문 기록 (오프라인에서 보기용)
const LS_OUTBOX = "sba_sheet_outbox"; // { 방문번호: { rev, email, op, id, visit?, error? } }
const REQUEST_TIMEOUT_MS = 60000; // Apps Script는 첫 응답이 느릴 수 있어 넉넉히 둡니다.
const POLL_MS = 120000;
const BATCH_SIZE = 50;

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

let account = readJson(LS_SESSION, null);
let serverVisits = readJson(LS_CACHE, []);
const visitListeners = new Set();
const statusListeners = new Set();
const IDLE_STATUS = { syncing: false, lastSyncAt: null, error: "" };
let status = IDLE_STATUS;
let onAuthLost = null;

// ---------- 요청 ----------

async function call(action, payload = {}) {
  const usedSession = account && account.session;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let body;
  try {
    // text/plain으로 보내야 브라우저가 사전 확인(preflight) 요청을 하지 않습니다.
    // Apps Script는 사전 확인 요청을 처리하지 못합니다.
    const res = await fetch(DB_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, session: usedSession, ...payload }),
      signal: controller.signal,
    });
    body = await res.json();
  } catch {
    throw new Error("구글 시트에 연결하지 못했습니다. 인터넷 연결을 확인해주세요.");
  } finally {
    clearTimeout(timer);
  }
  if (body.ok) return body.data;
  if (body.code === "auth" && usedSession && account && account.session === usedSession) {
    clearAccount();
    if (onAuthLost) onAuthLost(body.error);
  }
  throw new Error(body.error || "구글 시트 처리 중 오류가 났습니다.");
}

// ---------- 로그인 상태 ----------

function setAccount(next) {
  account = next;
  localStorage.setItem(LS_SESSION, JSON.stringify(next));
}

// 보낼 목록은 남겨둡니다. 같은 계정으로 다시 로그인하면 이어서 보냅니다.
function clearAccount() {
  account = null;
  serverVisits = [];
  status = IDLE_STATUS;
  localStorage.removeItem(LS_SESSION);
  localStorage.removeItem(LS_CACHE);
}

async function login(idToken) {
  setAccount(await call("login", { idToken }));
  return account.user;
}

function getUser() {
  return account && account.user;
}

// ---------- 보낼 목록 ----------

function readOutbox() {
  return readJson(LS_OUTBOX, {});
}

function writeOutbox(outbox) {
  const text = JSON.stringify(outbox);
  try {
    localStorage.setItem(LS_OUTBOX, text);
  } catch {
    // 저장 공간이 부족하면 다시 받을 수 있는 캐시를 비우고 한 번 더 시도합니다.
    localStorage.removeItem(LS_CACHE);
    try {
      localStorage.setItem(LS_OUTBOX, text);
    } catch {
      throw new Error("이 기기의 저장 공간이 부족해 기록하지 못했습니다.");
    }
  }
}

function myOutbox() {
  const user = getUser();
  return user ? Object.values(readOutbox()).filter((e) => e.email === user.email) : [];
}

function enqueue(entries) {
  const user = getUser();
  if (!user) throw new Error("로그인이 필요합니다.");
  const outbox = readOutbox();
  entries.forEach((e) => {
    outbox[e.id] = { ...e, email: user.email, rev: crypto.randomUUID() };
  });
  writeOutbox(outbox);
  notify();
  sync();
}

// ---------- 방문 기록 ----------

// 시트에서 받은 기록 위에 아직 보내지 못한 변경을 덮어 보여줍니다.
// snapshot: 업체·지역이 기록에 함께 저장돼 있어, 이 기기 목록에 없는 병원도 집계할 수 있다는 표시
function getVisits() {
  const byId = new Map(serverVisits.map((v) => [v.id, { ...v, snapshot: true }]));
  myOutbox().forEach((e) => {
    if (e.op === "delete") byId.delete(e.id);
    else byId.set(e.id, { ...e.visit, snapshot: true, unsent: true, sendError: e.error || "" });
  });
  return Array.from(byId.values());
}

// 작성자는 서버가 로그인한 계정으로 정합니다. 여기 값은 보내기 전 화면 표시용입니다.
function saveVisit(visit) {
  const { snapshot, unsent, sendError, ...fields } = visit;
  const user = getUser() || {};
  if (!fields.createdByEmail) Object.assign(fields, { createdBy: user.name, createdByEmail: user.email });
  enqueue([{ op: "save", id: visit.id, visit: fields }]);
}

// 예전에 이 기기에만 저장한 기록을 한꺼번에 올립니다. 작성자는 로그인한 사람이 됩니다.
function importVisits(visits) {
  const user = getUser() || {};
  enqueue(
    visits.map((v) => ({ op: "save", id: v.id, visit: { ...v, createdBy: user.name, createdByEmail: user.email } }))
  );
}

function deleteVisit(id) {
  enqueue([{ op: "delete", id }]);
}

function notify() {
  const visits = getVisits();
  visitListeners.forEach((cb) => cb(visits));
  notifyStatus();
}

function getStatus() {
  const entries = myOutbox();
  return { ...status, unsent: entries.length, rejected: entries.filter((e) => e.error).length };
}

function notifyStatus() {
  const s = getStatus();
  statusListeners.forEach((cb) => cb(s));
}

function setServerVisits(visits) {
  serverVisits = visits;
  try {
    localStorage.setItem(LS_CACHE, JSON.stringify(visits));
  } catch {
    localStorage.removeItem(LS_CACHE); // 공간이 부족하면 오프라인 보기만 포기합니다.
  }
}

async function flushOutbox() {
  const tried = new Set();
  const session = account.session;
  for (;;) {
    const batch = myOutbox()
      .filter((e) => !tried.has(e.rev))
      .slice(0, BATCH_SIZE);
    if (!batch.length) return;
    batch.forEach((e) => tried.add(e.rev));
    const { results } = await call("saveVisits", {
      items: batch.map((e) => (e.op === "delete" ? { op: "delete", id: e.id } : { op: "save", visit: e.visit })),
    });
    if (!account || account.session !== session) return;

    const resultById = new Map(results.map((r) => [r.id, r]));
    const serverById = new Map(serverVisits.map((v) => [v.id, v]));
    const outbox = readOutbox();
    batch.forEach((sent) => {
      const result = resultById.get(sent.id);
      if (!result) return;
      if (result.ok) {
        if (result.visit) serverById.set(sent.id, result.visit);
        else serverById.delete(sent.id);
      }
      // 보내는 사이에 다시 고친 기록은 지우지 않고 다음 차례에 보냅니다.
      const current = outbox[sent.id];
      if (!current || current.rev !== sent.rev) return;
      if (result.ok) delete outbox[sent.id];
      else current.error = result.error;
    });
    writeOutbox(outbox);
    setServerVisits(Array.from(serverById.values()));
    notify();
  }
}

let syncAgain = false;

async function sync() {
  if (!account) return;
  if (status.syncing) {
    syncAgain = true;
    return;
  }
  const session = account.session;
  const sameAccount = () => account && account.session === session;
  status = { ...status, syncing: true };
  notifyStatus();
  let error = "";
  try {
    do {
      syncAgain = false;
      await flushOutbox();
      if (!sameAccount()) return;
      const data = await call("listVisits");
      if (!sameAccount()) return;
      setAccount({ ...account, user: data.user });
      setServerVisits(data.visits);
    } while (syncAgain);
  } catch (err) {
    error = err.message;
  }
  if (!sameAccount()) return; // 보내는 동안 로그아웃하거나 계정이 바뀐 경우
  status = { syncing: false, lastSyncAt: error ? status.lastSyncAt : new Date(), error };
  notify();
}

function onVisits(callback) {
  visitListeners.add(callback);
  callback(getVisits());
  sync();
  return () => visitListeners.delete(callback);
}

function onStatus(callback) {
  statusListeners.add(callback);
  callback(getStatus());
}

if (window.APP_CONFIG.IS_SHEET_MODE) {
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) sync();
  });
  setInterval(() => {
    if (!document.hidden) sync();
  }, POLL_MS);
}

window.SheetDb = {
  call,
  login,
  logout: clearAccount,
  getUser,
  setAuthLostHandler: (cb) => (onAuthLost = cb),
  onVisits,
  onStatus,
  getStatus,
  sync,
  saveVisit,
  importVisits,
  deleteVisit,
};
