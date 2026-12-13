// ============================================================
// store.js — 데이터 레이어
// Firebase가 설정되어 있으면 Firestore 실시간 동기화를 사용하고,
// 설정되어 있지 않으면 localStorage 기반 데모 모드로 동작합니다.
// 두 경우 모두 동일한 인터페이스(window.Store)를 제공하므로
// 다른 화면 코드는 모드를 신경쓰지 않아도 됩니다.
// ============================================================

// 구글 시트 모드에서는 방문 기록·사용자만 시트(sheet-db.js)를 쓰고, 지점 목록과
// 상태·담당자·메모는 데모 모드와 똑같이 이 기기에 저장합니다.
const SHEET = window.APP_CONFIG.IS_SHEET_MODE;
const DEMO = window.APP_CONFIG.IS_DEMO_MODE || SHEET;
const LS_BRANCHES_KEY = "sba_branches";
const LS_USERS_KEY = "sba_users";

let firebaseApp = null;
let db = null;

async function initFirebaseIfNeeded() {
  if (DEMO) return;
  const { initializeApp } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js");
  const firestore = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
  firebaseApp = initializeApp(window.APP_CONFIG.FIREBASE_CONFIG);
  db = firestore.getFirestore(firebaseApp);
  window.__firestore = firestore;
  window.__db = db;
}

function readLocal(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "[]");
  } catch {
    return [];
  }
}
function writeLocal(key, arr) {
  localStorage.setItem(key, JSON.stringify(arr));
}
function uid() {
  return "id_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// ---------- 지점(branch) CRUD ----------

const branchListeners = [];

function notifyBranches() {
  const list = readLocal(LS_BRANCHES_KEY);
  branchListeners.forEach((cb) => cb(list));
}

async function onBranchesChange(callback) {
  await initFirebaseIfNeeded();
  if (DEMO) {
    branchListeners.push(callback);
    notifyBranches();
    return () => {
      const i = branchListeners.indexOf(callback);
      if (i >= 0) branchListeners.splice(i, 1);
    };
  }
  const { collection, onSnapshot } = window.__firestore;
  const ref = collection(db, "branches");
  return onSnapshot(ref, (snap) => {
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    callback(list);
  });
}

async function addBranch(data) {
  await initFirebaseIfNeeded();
  const now = new Date().toISOString();
  if (DEMO) {
    const list = readLocal(LS_BRANCHES_KEY);
    const item = { id: uid(), ...data, createdAt: now, updatedAt: now };
    list.push(item);
    writeLocal(LS_BRANCHES_KEY, list);
    notifyBranches();
    return item.id;
  }
  const { collection, addDoc, serverTimestamp } = window.__firestore;
  const ref = await addDoc(collection(db, "branches"), {
    ...data,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

// 수천 건 단위의 대량 가져오기(경쟁사 거래처 등) 전용. addBranch를 건수만큼
// 반복 호출하면 매번 전체 목록이 다시 렌더링돼 브라우저가 멎을 수 있으므로,
// DEMO 모드는 한 번에 저장 후 알림 1회만 보내고, Firestore는 배치(최대 450건)로
// 나눠 커밋해 스냅샷 알림 횟수를 크게 줄입니다.
async function addBranchesBulk(dataList) {
  await initFirebaseIfNeeded();
  const now = new Date().toISOString();
  if (DEMO) {
    const list = readLocal(LS_BRANCHES_KEY);
    dataList.forEach((data) => {
      list.push({ id: uid(), ...data, createdAt: now, updatedAt: now });
    });
    writeLocal(LS_BRANCHES_KEY, list);
    notifyBranches();
    return;
  }
  const { collection, doc, writeBatch, serverTimestamp } = window.__firestore;
  const CHUNK_SIZE = 450; // Firestore 배치 쓰기 최대 500건 제한에 여유를 둠
  for (let i = 0; i < dataList.length; i += CHUNK_SIZE) {
    const chunk = dataList.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach((data) => {
      const ref = doc(collection(db, "branches"));
      batch.set(ref, { ...data, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    });
    await batch.commit();
  }
}

async function updateBranch(id, data) {
  await initFirebaseIfNeeded();
  const now = new Date().toISOString();
  if (DEMO) {
    const list = readLocal(LS_BRANCHES_KEY);
    const idx = list.findIndex((b) => b.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...data, updatedAt: now };
      writeLocal(LS_BRANCHES_KEY, list);
      notifyBranches();
    }
    return;
  }
  const { doc, updateDoc, serverTimestamp } = window.__firestore;
  await updateDoc(doc(db, "branches", id), { ...data, updatedAt: serverTimestamp() });
}

async function deleteBranch(id) {
  await initFirebaseIfNeeded();
  if (DEMO) {
    const list = readLocal(LS_BRANCHES_KEY).filter((b) => b.id !== id);
    writeLocal(LS_BRANCHES_KEY, list);
    notifyBranches();
    return;
  }
  const { doc, deleteDoc } = window.__firestore;
  await deleteDoc(doc(db, "branches", id));
}

// ---------- 방문 기록(visit) — 지점별 입장/퇴장 이력 ----------

const LS_VISITS_KEY = "sba_visits";
const LS_UPLOADED_KEY = "sba_visits_uploaded"; // 시트로 올린 예전 기록의 id

// 방문 기록의 branchId에 넣는 병원 번호. 지점 id는 기기마다 다르게 만들어지므로
// 시트로 공유할 때는 원본 명단의 번호를 씁니다.
function branchKey(branch) {
  return SHEET ? branch.competitorKey || branch.sheetKey || branch.id : branch.id;
}

// 구글 시트를 쓰기 전에 이 기기에만 저장한 방문 기록 중 아직 올리지 않은 것
function getLegacyVisits() {
  if (!SHEET) return [];
  const uploaded = new Set(readLocal(LS_UPLOADED_KEY));
  return readLocal(LS_VISITS_KEY).filter((v) => v.checkIn && !uploaded.has(v.id));
}

// 원래 기록은 지우지 않고, 올린 id만 따로 적어 둡니다.
function uploadLegacyVisits() {
  const legacy = getLegacyVisits();
  const branchById = new Map(readLocal(LS_BRANCHES_KEY).map((b) => [b.id, b]));
  window.SheetDb.importVisits(
    legacy.map((v) => {
      const branch = branchById.get(v.branchId) || {};
      return {
        id: v.id,
        branchId: branch.id ? branchKey(branch) : v.branchId,
        branchName: v.branchName || branch.name || "(병원명 없음)",
        checkIn: v.checkIn,
        outcome: v.outcome || "",
        note: v.note || "",
        nextVisit: v.nextVisit || "",
        competitorName: v.competitorName || branch.competitorName || "",
        competitorRegion: v.competitorRegion || branch.competitorRegion || "",
      };
    })
  );
  writeLocal(LS_UPLOADED_KEY, readLocal(LS_UPLOADED_KEY).concat(legacy.map((v) => v.id)));
}
const visitListeners = []; // { branchId, callback } — 지점별 구독 (모달 열려있는 동안)
const allVisitsListeners = []; // 전체 방문기록 구독 (사이드바 "최근 방문 기록" 패널)

function notifyVisits(branchId) {
  const all = readLocal(LS_VISITS_KEY);
  visitListeners
    .filter((l) => l.branchId === branchId)
    .forEach((l) => l.callback(all.filter((v) => v.branchId === branchId)));
  allVisitsListeners.forEach((cb) => cb(all));
}

async function onVisitsChange(branchId, callback) {
  if (SHEET) return window.SheetDb.onVisits((all) => callback(all.filter((v) => v.branchId === branchId)));
  await initFirebaseIfNeeded();
  if (DEMO) {
    const listener = { branchId, callback };
    visitListeners.push(listener);
    notifyVisits(branchId);
    return () => {
      const i = visitListeners.indexOf(listener);
      if (i >= 0) visitListeners.splice(i, 1);
    };
  }
  const { collection, query, where, onSnapshot } = window.__firestore;
  const ref = query(collection(db, "visits"), where("branchId", "==", branchId));
  return onSnapshot(ref, (snap) => {
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    callback(list);
  });
}

async function onAllVisitsChange(callback) {
  if (SHEET) return window.SheetDb.onVisits(callback);
  await initFirebaseIfNeeded();
  if (DEMO) {
    allVisitsListeners.push(callback);
    callback(readLocal(LS_VISITS_KEY));
    return () => {
      const i = allVisitsListeners.indexOf(callback);
      if (i >= 0) allVisitsListeners.splice(i, 1);
    };
  }
  const { collection, onSnapshot } = window.__firestore;
  const ref = collection(db, "visits");
  return onSnapshot(ref, (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  });
}

async function addVisit(data) {
  if (SHEET) return window.SheetDb.saveVisit({ ...data, id: crypto.randomUUID() });
  await initFirebaseIfNeeded();
  const now = new Date().toISOString();
  if (DEMO) {
    const list = readLocal(LS_VISITS_KEY);
    const item = { id: uid(), ...data, createdAt: now, updatedAt: now };
    list.push(item);
    writeLocal(LS_VISITS_KEY, list);
    notifyVisits(data.branchId);
    return item.id;
  }
  const { collection, addDoc, serverTimestamp } = window.__firestore;
  const ref = await addDoc(collection(db, "visits"), {
    ...data,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

// 구글 시트 모드에서는 기록 전체를 보내므로 data에 기록의 모든 항목이 있어야 합니다.
async function updateVisit(id, data) {
  if (SHEET) return window.SheetDb.saveVisit({ ...data, id });
  await initFirebaseIfNeeded();
  const now = new Date().toISOString();
  if (DEMO) {
    const list = readLocal(LS_VISITS_KEY);
    const idx = list.findIndex((v) => v.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...data, updatedAt: now };
      writeLocal(LS_VISITS_KEY, list);
      notifyVisits(list[idx].branchId);
    }
    return;
  }
  const { doc, updateDoc, serverTimestamp } = window.__firestore;
  await updateDoc(doc(db, "visits", id), { ...data, updatedAt: serverTimestamp() });
}

async function deleteVisit(id) {
  if (SHEET) return window.SheetDb.deleteVisit(id);
  await initFirebaseIfNeeded();
  if (DEMO) {
    const list = readLocal(LS_VISITS_KEY);
    const target = list.find((v) => v.id === id);
    writeLocal(LS_VISITS_KEY, list.filter((v) => v.id !== id));
    if (target) notifyVisits(target.branchId);
    return;
  }
  const { doc, deleteDoc } = window.__firestore;
  await deleteDoc(doc(db, "visits", id));
}

// ---------- 사용자(user) / 권한 ----------

const userListeners = [];
function notifyUsers() {
  const list = readLocal(LS_USERS_KEY);
  userListeners.forEach((cb) => cb(list));
}

// 구글 시트 모드: 사용자 목록은 관리자만 볼 수 있습니다. 내 권한이 빠졌는지는
// 서버가 요청마다 확인하므로(sheet-db.js) 직원에게는 목록을 주지 않습니다.
let sheetUsersCallback = null;

async function refreshSheetUsers() {
  const me = window.SheetDb.getUser();
  if (!me || me.role !== "admin" || !sheetUsersCallback) return;
  const { users } = await window.SheetDb.call("listUsers");
  sheetUsersCallback(users.map((u) => ({ ...u, id: u.email })));
}

async function onUsersChange(callback) {
  if (SHEET) {
    sheetUsersCallback = callback;
    await refreshSheetUsers().catch((err) => console.warn("사용자 목록을 불러오지 못했습니다:", err.message));
    return () => (sheetUsersCallback = null);
  }
  await initFirebaseIfNeeded();
  if (DEMO) {
    userListeners.push(callback);
    notifyUsers();
    return () => {
      const i = userListeners.indexOf(callback);
      if (i >= 0) userListeners.splice(i, 1);
    };
  }
  const { collection, onSnapshot } = window.__firestore;
  const ref = collection(db, "users");
  return onSnapshot(ref, (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  });
}

async function upsertUser(idOrUid, data) {
  if (SHEET) {
    await window.SheetDb.call("setUserRole", { email: idOrUid, role: data.role });
    return refreshSheetUsers();
  }
  await initFirebaseIfNeeded();
  if (DEMO) {
    const list = readLocal(LS_USERS_KEY);
    const idx = list.findIndex((u) => u.id === idOrUid);
    if (idx >= 0) list[idx] = { ...list[idx], ...data };
    else list.push({ id: idOrUid, ...data });
    writeLocal(LS_USERS_KEY, list);
    notifyUsers();
    return;
  }
  const { doc, setDoc } = window.__firestore;
  await setDoc(doc(db, "users", idOrUid), data, { merge: true });
}

// 관리자가 사용자를 탈퇴(추방) 처리 — users 문서를 제거하면 앱 접근 권한이 즉시 차단됩니다.
async function deleteUser(id) {
  if (SHEET) {
    await window.SheetDb.call("removeUser", { email: id });
    return refreshSheetUsers();
  }
  await initFirebaseIfNeeded();
  if (DEMO) {
    const list = readLocal(LS_USERS_KEY).filter((u) => u.id !== id);
    writeLocal(LS_USERS_KEY, list);
    notifyUsers();
    return;
  }
  const { doc, deleteDoc } = window.__firestore;
  await deleteDoc(doc(db, "users", id));
}

window.Store = {
  isDemo: DEMO,
  branchKey,
  getLegacyVisits,
  uploadLegacyVisits,
  onBranchesChange,
  addBranch,
  addBranchesBulk,
  updateBranch,
  deleteBranch,
  onVisitsChange,
  onAllVisitsChange,
  addVisit,
  updateVisit,
  deleteVisit,
  onUsersChange,
  upsertUser,
  deleteUser,
};
