// ============================================================
// visit-stats.js — 이탈업체(서울그린·다솜·예닮·미소환경) 거래 병원 방문 집계
//
// 방문 기록(visits)을 병원(branches)의 경쟁사 정보와 연결해 업체별·지역별·담당자별로 셉니다.
// 세는 기준을 바꾸면 시트의 "주간보고"를 만드는 google-apps-script/sheet-db.gs도 같이 고쳐야 합니다.
// 데이터를 새로 저장하지 않고 화면을 열 때마다 방문 기록에서 다시 계산합니다.
//
// 세는 기준
// - 방문 건수와 결과별 건수: 방문 1회 = 1건 (방문 일시가 기간 안에 있는 기록)
// - 방문 병원: 같은 병원을 여러 번 방문해도 1곳
// - 전환율: 기간 안에 "전환"이 기록된 병원 수 ÷ 방문 병원 수
// ============================================================

const VISIT_OUTCOMES = ["전환", "협의중", "재방문 예정", "거절", "부재"];
const NO_OUTCOME = "미입력";

// label: 화면 표시 이름, prefix: 거래처 데이터의 업체명이 이 글자로 시작하면 해당 업체로 봅니다.
const TARGET_VENDORS = [
  { label: "서울그린", prefix: "서울그린" },
  { label: "다솜환경산업", prefix: "다솜" },
  { label: "예닮환경", prefix: "예닮" },
  { label: "미소환경", prefix: "미소환경" },
];

function findVendor(competitorName) {
  const name = (competitorName || "").trim();
  return TARGET_VENDORS.find((v) => name.startsWith(v.prefix)) || null;
}

// ---------- 기간 (모두 사용자 기기의 현지 날짜 기준, YYYY-MM-DD) ----------

function toDateKey(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 한 주는 월요일~일요일입니다.
function getPeriodRange(period, today = new Date()) {
  const y = today.getFullYear();
  const m = today.getMonth();
  const day = today.getDate();
  if (period === "this-month") {
    return { from: toDateKey(new Date(y, m, 1)), to: toDateKey(new Date(y, m + 1, 0)) };
  }
  const monday = day - ((today.getDay() + 6) % 7) - (period === "last-week" ? 7 : 0);
  return { from: toDateKey(new Date(y, m, monday)), to: toDateKey(new Date(y, m, monday + 6)) };
}

// ---------- 집계 ----------

function newBucket(label) {
  const outcomes = {};
  [...VISIT_OUTCOMES, NO_OUTCOME].forEach((o) => (outcomes[o] = 0));
  return { label, visits: 0, outcomes, hospitalIds: new Set(), convertedIds: new Set() };
}

function addToBucket(bucket, visit) {
  const outcome = VISIT_OUTCOMES.includes(visit.outcome) ? visit.outcome : NO_OUTCOME;
  bucket.visits++;
  bucket.outcomes[outcome]++;
  bucket.hospitalIds.add(visit.branchId);
  if (outcome === "전환") bucket.convertedIds.add(visit.branchId);
}

function finishBucket(b) {
  const hospitals = b.hospitalIds.size;
  return {
    label: b.label,
    visits: b.visits,
    hospitals,
    outcomes: b.outcomes,
    conversionRate: hospitals ? b.convertedIds.size / hospitals : null,
  };
}

function computeStats(visits, branches, from, to) {
  const branchById = new Map(branches.map((b) => [b.id, b]));
  const byVendor = new Map(TARGET_VENDORS.map((v) => [v.label, newBucket(v.label)]));
  const byRegion = new Map();
  const byStaff = new Map();
  const total = newBucket("합계");
  let otherVisits = 0; // 이탈업체 4곳의 거래 병원이 아닌 방문
  let unlinkedVisits = 0; // 병원이 목록에서 삭제되어 업체를 알 수 없는 방문

  visits.forEach((v) => {
    if (!v.checkIn) return;
    const dateKey = toDateKey(new Date(v.checkIn));
    if (dateKey < from || dateKey > to) return;

    // 방문을 기록할 때 남겨둔 업체·지역을 우선 쓰고, 없으면(이전 기록) 병원 정보에서 찾습니다.
    const branch = branchById.get(v.branchId);
    const competitorName = v.competitorName || (branch && branch.competitorName) || "";
    if (!competitorName && !branch && !v.snapshot) {
      unlinkedVisits++;
      return;
    }
    const vendor = findVendor(competitorName);
    if (!vendor) {
      otherVisits++;
      return;
    }
    const region = v.competitorRegion || (branch && branch.competitorRegion) || "지역 미상";
    if (!byRegion.has(region)) byRegion.set(region, newBucket(region));
    const person = v.createdByEmail || v.createdBy || "";
    if (!byStaff.has(person)) byStaff.set(person, newBucket(v.createdBy || "작성자 미상"));
    addToBucket(byStaff.get(person), v);
    addToBucket(byVendor.get(vendor.label), v);
    addToBucket(byRegion.get(region), v);
    addToBucket(total, v);
  });

  const sortedBuckets = (map) =>
    Array.from(map.values())
      .map(finishBucket)
      .sort((a, b) => b.visits - a.visits || a.label.localeCompare(b.label, "ko"));
  return {
    from,
    to,
    vendors: Array.from(byVendor.values()).map(finishBucket),
    regions: sortedBuckets(byRegion),
    staff: sortedBuckets(byStaff),
    total: finishBucket(total),
    otherVisits,
    unlinkedVisits,
  };
}

// ---------- 표 만들기 (화면·복사 공용) ----------

function tableRows(firstHeader, rows, total) {
  const header = [firstHeader, "방문 건수", "방문 병원", ...VISIT_OUTCOMES, NO_OUTCOME, "전환율"];
  const toCells = (r) => [
    r.label,
    r.visits,
    r.hospitals,
    ...VISIT_OUTCOMES.map((o) => r.outcomes[o]),
    r.outcomes[NO_OUTCOME],
    r.conversionRate == null ? "-" : `${(r.conversionRate * 100).toFixed(1)}%`,
  ];
  return { header, body: rows.map(toCells), footer: toCells(total) };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// inline=true 이면 한글·워드·엑셀에 붙여넣어도 테두리가 유지되도록 스타일을 직접 넣습니다.
function tableHtml(t, inline) {
  const style = inline ? ' style="border:1px solid #999;padding:4px 8px"' : "";
  const tr = (cells, tag) => `<tr>${cells.map((c) => `<${tag}${style}>${escapeHtml(c)}</${tag}>`).join("")}</tr>`;
  const tableAttr = inline ? ' style="border-collapse:collapse"' : ' class="visit-stats-table"';
  return (
    `<table${tableAttr}><thead>${tr(t.header, "th")}</thead>` +
    `<tbody>${t.body.map((r) => tr(r, "td")).join("")}</tbody>` +
    `<tfoot>${tr(t.footer, "td")}</tfoot></table>`
  );
}

function tableText(t) {
  return [t.header, ...t.body, t.footer].map((r) => r.join("\t")).join("\n");
}

function statsNotes(stats) {
  const notes = ["전환율 = 전환 병원 수 ÷ 방문 병원 수 (같은 병원은 1곳으로 계산)"];
  if (stats.otherVisits) notes.push(`이탈업체 4곳 외 병원 방문 ${stats.otherVisits}건은 제외했습니다.`);
  if (stats.unlinkedVisits) {
    notes.push(`목록에서 삭제된 병원의 방문 ${stats.unlinkedVisits}건은 업체를 알 수 없어 제외했습니다.`);
  }
  return notes;
}

function buildReport(stats) {
  const title = `이탈업체 방문 집계 (${stats.from} ~ ${stats.to})`;
  const vendorTable = tableRows("업체", stats.vendors, stats.total);
  const regionTable = tableRows("지역", stats.regions, stats.total);
  const staffTable = tableRows("담당자", stats.staff, stats.total);
  const notes = statsNotes(stats);
  return {
    screenHtml:
      `<h3>업체별</h3><div class="visit-stats-scroll">${tableHtml(vendorTable, false)}</div>` +
      `<h3>지역별</h3>` +
      (stats.regions.length
        ? `<div class="visit-stats-scroll">${tableHtml(regionTable, false)}</div>` +
          `<h3>담당자별</h3><div class="visit-stats-scroll">${tableHtml(staffTable, false)}</div>`
        : `<p class="hint">이 기간에 이탈업체 거래 병원 방문 기록이 없습니다.</p>`) +
      notes.map((n) => `<p class="hint">${escapeHtml(n)}</p>`).join(""),
    copyHtml:
      `<p><b>${escapeHtml(title)}</b></p><p>업체별</p>${tableHtml(vendorTable, true)}` +
      `<p>지역별</p>${tableHtml(regionTable, true)}` +
      `<p>담당자별</p>${tableHtml(staffTable, true)}` +
      notes.map((n) => `<p>${escapeHtml(n)}</p>`).join(""),
    copyText: [
      title, "",
      "[업체별]", tableText(vendorTable), "",
      "[지역별]", tableText(regionTable), "",
      "[담당자별]", tableText(staffTable), "",
      ...notes,
    ].join("\n"),
  };
}

// ---------- 화면 ----------

let getData = null; // () => { visits, branches }
let currentReport = null;
const el = (id) => document.getElementById(id);

function isOpen() {
  return !el("visit-stats-modal").hidden;
}

function refresh() {
  if (!getData || !isOpen()) return;
  const period = el("visit-stats-period").value;
  const fromEl = el("visit-stats-from");
  const toEl = el("visit-stats-to");
  if (period !== "custom") {
    const range = getPeriodRange(period);
    fromEl.value = range.from;
    toEl.value = range.to;
  }
  fromEl.disabled = toEl.disabled = period !== "custom";

  const resultEl = el("visit-stats-result");
  el("visit-stats-copy-status").textContent = "";
  currentReport = null;
  if (!fromEl.value || !toEl.value || fromEl.value > toEl.value) {
    resultEl.innerHTML = `<p class="hint">시작일과 종료일을 올바르게 선택해주세요.</p>`;
  } else {
    const { visits, branches } = getData();
    currentReport = buildReport(computeStats(visits, branches, fromEl.value, toEl.value));
    resultEl.innerHTML = currentReport.screenHtml;
  }
  el("visit-stats-copy-btn").disabled = !currentReport;
}

// 클립보드 API를 쓸 수 없는 환경(앱 안의 웹뷰 등)을 위한 예비 방식
function copyWithCopyEvent(copyHtml, copyText) {
  let handled = false;
  const onCopy = (e) => {
    e.clipboardData.setData("text/html", copyHtml);
    e.clipboardData.setData("text/plain", copyText);
    e.preventDefault();
    handled = true;
  };
  document.addEventListener("copy", onCopy);
  try {
    return document.execCommand("copy") && handled;
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

async function copyReport() {
  if (!currentReport) return;
  const statusEl = el("visit-stats-copy-status");
  const { copyHtml, copyText } = currentReport;
  try {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([copyHtml], { type: "text/html" }),
          "text/plain": new Blob([copyText], { type: "text/plain" }),
        }),
      ]);
    } catch (err) {
      if (!copyWithCopyEvent(copyHtml, copyText)) throw err;
    }
    statusEl.className = "sync-status success";
    statusEl.textContent = "복사했습니다. 보고서에 붙여넣으세요.";
  } catch {
    statusEl.className = "sync-status error";
    statusEl.textContent = "복사하지 못했습니다. 표를 직접 선택해 복사해주세요.";
  }
}

function init(dataGetter) {
  getData = dataGetter;
  el("open-visit-stats-btn").addEventListener("click", () => {
    el("visit-stats-modal").hidden = false;
    refresh();
  });
  el("close-visit-stats-btn").addEventListener("click", () => {
    el("visit-stats-modal").hidden = true;
  });
  ["visit-stats-period", "visit-stats-from", "visit-stats-to"].forEach((id) =>
    el(id).addEventListener("change", refresh)
  );
  el("visit-stats-copy-btn").addEventListener("click", copyReport);
}

window.VisitStats = { escapeHtml, OUTCOMES: VISIT_OUTCOMES, NO_OUTCOME, init, refresh, getPeriodRange, computeStats, buildReport };
