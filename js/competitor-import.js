// ============================================================
// competitor-import.js — "서울그린 영업 관련정리.xlsx" (경쟁사 계약처 명단)에서
// 추출한 정적 데이터(data/competitor-hospitals-seoul.json)를 가져와
// 지점 목록에 추가하는 기능.
//
// 이 데이터는 실시간 연동이 아니라, 특정 시점에 엑셀 파일에서 한 번 추출해
// 저장해둔 스냅샷입니다(사업자번호 기준, 없으면 병원명+주소 기준으로 중복 제거 완료).
// 최신화하려면 새 엑셀을 같은 방식으로 다시 추출해 이 JSON 파일을 교체해야 합니다.
// ============================================================

let cachedRecords = null;

async function fetchCompetitorHospitals() {
  // 구글 시트 모드에서는 로그인한 사람만 볼 수 있는 시트의 "병원명단" 탭에서 받습니다.
  if (window.APP_CONFIG.IS_SHEET_MODE) {
    const { hospitals } = await window.SheetDb.call("listHospitals");
    if (!hospitals.length) throw new Error("시트에 병원 명단이 없습니다. 관리자가 명단 파일을 먼저 올려야 합니다.");
    return hospitals;
  }
  if (cachedRecords) return cachedRecords;
  const res = await fetch("data/competitor-hospitals-seoul.json");
  if (!res.ok) throw new Error("경쟁사 거래처 데이터를 불러오지 못했습니다.");
  cachedRecords = await res.json();
  return cachedRecords;
}

// 관리자가 PC에 있는 명단 파일(JSON)을 골라 시트의 "병원명단" 탭 전체를 바꿉니다.
async function uploadHospitalsFile(file) {
  let hospitals;
  try {
    hospitals = JSON.parse(await file.text());
  } catch {
    throw new Error("명단 파일을 읽지 못했습니다. competitor-hospitals-seoul.json 파일이 맞는지 확인해주세요.");
  }
  const { count } = await window.SheetDb.call("replaceHospitals", { hospitals });
  return count;
}

// 재가져오기 시 이미 추가된 항목을 건너뛰기 위한 고유 키 (원본 데이터의 id 기준).
function competitorKey(record) {
  return "competitor:" + record.id;
}

window.CompetitorImport = {
  fetchCompetitorHospitals,
  competitorKey,
  uploadHospitalsFile,
};
