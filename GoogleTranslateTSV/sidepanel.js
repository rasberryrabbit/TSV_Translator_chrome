const $ = id => document.getElementById(id);
// chrome.i18n: 브라우저 로케일이 ko면 한국어, 그 외 로케일은 default locale(en)로
// 표시된다. 키는 _locales/{en,ko}/messages.json에 있다.
const msg = (key, ...subs) =>
  chrome.i18n.getMessage(key, subs.length ? subs.map(String) : undefined) || key;
// 묶음(그룹) 요청 안에서 지금까지 확정된 줄 수를 실시간 표시한다(0.5.4).
// 그룹 시작에 0/N을 보여주고, 행이 저장될 때마다 카운터를 올린다. 개별 행
// 요청에서는 의미가 없으므로 요소를 숨긴다.
const BATCH_PROGRESS_INTERVAL_MS = 100;
let lastBatchPaintTime = 0;
const showBatchProgress = (done, total, force = false) => {
  const el = $('batchRows');
  el.hidden = false;
  const now = performance.now();
  if (!force && done > 0 && done < total && now - lastBatchPaintTime < BATCH_PROGRESS_INTERVAL_MS) {
    return;
  }
  lastBatchPaintTime = now;
  el.textContent = msg('progressBatchRows', done, total);
};
const hideBatchProgress = () => { $('batchRows').hidden = true; };
// DOM 값 변경만으로는 현재 JS 작업이 끝날 때까지 화면이 다시 그려지지 않는다.
// 각 행 카운터를 사용자에게 보여주기 위해 paint 기회를 양보한다. rAF는 창이
// 최소화돼 렌더링이 멈추면 발화하지 않으므로 250ms 폴백을 둔다 — 어느 쪽이든
// 먼저 도래하는 쪽으로 진행해 번역 루프가 멈추는 일을 막는다.
const yieldToPaint = () => new Promise(resolve => {
  let settled = false;
  const finish = () => { if (!settled) { settled = true; resolve(); } };
  requestAnimationFrame(finish);
  setTimeout(finish, 250);
});
// 정적 HTML의 한국어 문구를 로케일에 맞게 교체한다(스크립트가 body 끝에서
// 실행되므로 DOM이 이미 있다).
(function localizeDom() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const text = chrome.i18n.getMessage(el.dataset.i18n);
    if (text) el.textContent = text;
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    const text = chrome.i18n.getMessage(el.dataset.i18nTitle);
    if (text) el.title = text;
  }
})();
// 단위 키(unitRows 등)를 항목 레이블용 단수 키(unitRow)로 바꾼다 — 영어의
// 단복수 구분용("rows" 대 "row 12"). 한국어는 단복형이 같다.
const itemUnit = () => msg(progressUnit.replace(/s$/, ''));
let rows = [];
let fileName = 'translated.tsv';
let fileType = 'tsv';
let txtParts = null;
let txtLinePartIndices = [];
// 파일을 열 때의 원본 상태(0.5.11). 실행은 applyTxtTranslation이 rows와
// txtParts를 바꾸므로, 다시 실행(이어하기) 때 항목을 원본에서 다시 만들려면
// 파싱 직후의 복사본이 필요하다 — 변형된 rows로 다시 만들면 번역된 줄이 다시
// 원문이 되고(줄 모드), 문단 모드는 문단 구조 자체가 붕괴한다.
let pristineRows = [];
// 이번 세션에서 번역이 저장된 TXT 행 인덱스. 이어하기(건너뛰기)가 이 집합을 본다.
let txtDoneRows = new Set();
let workItems = [];
let runItems = [];
let progressUnit = 'unitRows';
let running = false;
let paused = false;
let stopRequested = false;
let haltedOnError = false;
let completed = 0, failed = 0, skipped = 0, processed = 0;
let tabId = null;
let targetLang = '';
// 감지된 원본 언어(GT 코드). 홑낫표 「」→" 변환(convertCornerQuotes)이 ja에서만
// 동작하도록 게이트하는 데 쓴다 — 「」는 중국어(번체) 본문에도 정상적으로
// 나타나므로 거기서는 건드리지 않는다. 감지 실패 시 빈 문자열(변환 없음).
let sourceLang = '';
// 실행 종료 시 표시할 진단 카운터: 정상 묶음 요청과 마커 폴백 전환을 구분한다.
let diagMergedRequests = 0;
// 스캔에 실패한 묶음 결과에서 첫 불일치 앞의 건강한 구간을 그대로 저장한 행 수.
let diagSalvagedRows = 0;
let diagMarkerFailures = 0;
let diagRemergeRequests = 0;
let diagFallbackSingleRows = 0;
let diagLeadingRecoveries = 0;
let diagInputChanges = 0;
let diagMissingDetected = 0;
let diagMissingRecovered = 0;

// TSV merging: consecutive rows are sent as one multi-line request to
// cut the number of Google Translate round-trips. Each row is prefixed with
// a {:0nn} placeholder marker (e.g. {:001}) and the result is split back by
// scanning those markers, so Google re-flowing the line breaks cannot move
// one row's translation into another row. When a marker is missing from the
// result, the group falls back to one request per row. Because the split no
// longer depends on line counts, row length no longer keeps long rows out of
// the group: consecutive rows are packed up to the per-request budget instead
// of one row per request.
const REQUEST_MAX_CHARS = 3200; // per-request source budget. Google's web
                                // input limit is 5,000 chars; the {:0nn}
                                // markers add at most ~280 more (40 rows
                                // × 6 chars + newlines), so a full batch
                                // stays around 3,480 chars — well inside.
const MERGE_MAX_ROWS = 40;      // max rows per merged request

// A single text beyond Google's input limit cannot be submitted at all.
// It is split at sentence boundaries into chunks that each pack as many
// whole sentences as fit per request, then translated in order — never one
// sentence per request.
const INPUT_SAFE_LIMIT = 2600;

// TXT 전용 요청 한도 (0.5.9). Google 번역 웹 입력 한도는 5,000자다. TXT는 줄/문단을
// 묶을 때 "마커 + 개행 + 이스케이프 확장분"까지 포함한 실제 전송 길이를 계산해
// 이 한도 안에서 가능한 만큼 채운다. 4,800은 5,000에서 약간의 여유를 둔 값이다.
// 한도를 넘는 단일 줄/문단은 문장 경계로 잘라 청크마다 한 요청씩 보낸다.
// (TSV는 기존 예산 REQUEST_MAX_CHARS/INPUT_SAFE_LIMIT을 그대로 쓴다.)
const TXT_REQUEST_LIMIT = 4800;
const MARKER_COST = 7;          // {:0nn}(6자) + 행 사이 개행(1자)
const ESCAPE_TOKEN_EXTRA = 8;   // content.js가 `\x`(2자)를 {ESCn_hhh}(10자)로 바꾸는 증가분
const ESCAPE_TOKEN_WIDTH = 10;  // 치환 후 토큰 폭 — 오프셋 매핑(protectedLength)용

// content.js의 protectBackslashEscapes가 늘리는 길이의 상한 추정. 단일 요청에서
// `\n`은 실제 개행으로 바뀌어 줄어들지만(2자→1자), 묶음 배치(merged=true)에서는
// 행 구분자와 구분하기 위해 `\n`도 토큰으로 보호되어 2자→10자로 늘어난다.
// 보수적으로 `\n`은 증가분 0으로 본다.
function escapeExtra(text, merged = false) {
  let extra = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') continue;
    if (text[i + 1] !== 'n') extra += ESCAPE_TOKEN_EXTRA;
    else if (merged) extra += ESCAPE_TOKEN_EXTRA;
    i++;
  }
  return extra;
}
// 홑낫표 변환 후 Google 입력란에 실제로 들어갈 길이(이스케이프 확장 포함).
// 묶음 배치 예산 계산 전용 — 행 구분 개행이 있는 요청 기준으로 계산한다.
function sendLength(text) {
  const converted = convertCornerQuotes(text);
  return converted.length + escapeExtra(converted, true);
}

// TXT 과대 항목 청크 분할의 길이 측정(0.5.11). content.js의 보호 규칙과 같은
// 조건을 쓴다 — 조각에 실제 개행이 있으면(과대 문단의 조각) `\n` 이스케이프도
// 토큰(2자→10자)으로 보호되므로 +8을 더하고, 없으면(과대 줄의 조각) 실제
// 개행으로 바뀌어 줄어드므로 0으로 둔다. 조각이 요청 한도를 넘어 Google 입력에
// 잘리거나 거절되는 것을 막는다.
function txtChunkMeasure(s) {
  return s.length + escapeExtra(s, s.includes('\n'));
}

function setStatus(message, error = false) {
  $('status').textContent = message;
  $('status').style.color = error ? '#d93025' : '#5f6368';
}
function render() {
  const total = workItems.length;
  // 방어용 상한: processed가 total을 넘는 일이 없어야 하지만, 그래도
  // 진행률과 바가 100%를 넘지 않게 clamp한다.
  const pct = total ? Math.min(100, Math.floor(processed / total * 100)) : 0;
  $('percent').textContent = `${pct}%`;
  $('count').textContent = msg('countProgress', processed, total, msg(progressUnit));
  $('progressBar').style.width = `${pct}%`;
  $('doneCount').textContent = msg('doneLabel', completed);
  $('failCount').textContent = msg('failLabel', failed);
  $('skipCount').textContent = msg('skipLabel', skipped);
  $('saveBtn').disabled = !rows.length;
  $('startBtn').disabled = !rows.length || running;
}

function parseTXT(text) {
  // Split while retaining each original line ending (CRLF, LF, or CR).
  const parts = text.split(/(\r\n|\n|\r)/);
  const linePartIndices = [];
  const parsedRows = [];
  for (let i = 0; i < parts.length; i += 2) {
    // A final empty segment after a line ending is not an extra content line.
    if (i === parts.length - 1 && i > 0 && parts[i] === '') break;
    linePartIndices.push(i);
    parsedRows.push([parts[i], '']);
  }
  return { rows: parsedRows, parts, linePartIndices };
}

function parseTSV(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map(line => {
    const index = line.indexOf('\t');
    if (index < 0) return [line, ''];
    return [line.slice(0, index), line.slice(index + 1)];
  });
}

function buildTxtParagraphTasks() {
  const tasks = [];
  let current = [];
  for (let i = 0; i < rows.length; i++) {
    const source = rows[i][0];
    if (!source.trim()) {
      if (current.length) {
        tasks.push({
          source: current.map(item => item.source).join('\n'),
          partIndices: current.map(item => item.partIndex)
        });
        current = [];
      }
      continue;
    }
    current.push({ source, partIndex: txtLinePartIndices[i] });
  }
  if (current.length) {
    tasks.push({
      source: current.map(item => item.source).join('\n'),
      partIndices: current.map(item => item.partIndex)
    });
  }
  return tasks;
}

function buildWorkItems() {
  if (fileType === 'txt') {
    if ($('paragraphMode').checked) {
      progressUnit = 'unitParagraphs';
      return buildTxtParagraphTasks().map((task, index) => ({ ...task, target: '', rowIndex: index }));
    }
    progressUnit = 'unitLines';
    return rows.map((row, index) => ({
      source: row[0],
      target: '',
      rowIndex: index,
      partIndices: [txtLinePartIndices[index]]
    }));
  }
  progressUnit = 'unitRows';
  return rows.map((row, index) => ({ source: row[0], target: row[1], rowIndex: index }));
}

// Group consecutive rows into merged requests. Empty rows, rows that alone
// fill the request budget, rows whose own text contains marker-like
// patterns (hasMarkerLikeText — they would desync the marker scan), and
// (when 건너뛰기 is on) already-filled rows break the group.
function buildTsvItems(items) {
  if (!$('mergeRows').checked) return items;
  const out = [];
  let group = null;
  let groupChars = 0;
  const flush = () => {
    if (!group) return;
    if (group.length === 1) out.push(group[0]);
    else out.push({ group: true, rows: group });
    group = null;
    groupChars = 0;
  };
  for (const item of items) {
    const filled = $('skipFilled').checked && item.target.trim();
    const mergeable = item.source.trim() && item.source.length <= REQUEST_MAX_CHARS &&
      !filled && !hasMarkerLikeText(item.source);
    if (!mergeable) { flush(); out.push(item); continue; }
    if (group && (groupChars + item.source.length > REQUEST_MAX_CHARS || group.length >= MERGE_MAX_ROWS)) flush();
    if (!group) group = [];
    group.push(item);
    groupChars += item.source.length;
  }
  flush();
  return out;
}

// TXT 묶음 (0.5.9): 줄(또는 문단) 항목을 실제 전송 길이가 TXT_REQUEST_LIMIT
// (5,000자 한도 안쪽)을 넘지 않는 범위에서 최대한 한 요청에 묶는다.
// - 길이는 마커·개행·이스케이프 확장까지 포함해 계산한다(sendLength + MARKER_COST).
// - 빈 줄은 묶음을 끊지 않는다. 빈 줄이 사이사이 있는 대사 파일도 계속 묶이도록,
//   빈 항목은 따로 모아 두었다가 묶음 뒤에 단독 항목으로 내보낸다(실행 루프가
//   건너뜀 처리하므로 원본 빈 줄과 줄바꿈은 그대로 보존된다).
// - 혼자서 한도를 넘는 항목, 본문에 마커 형태 텍스트가 있는 항목은 묶음에서 빠져
//   단일 경로로 간다. 한도를 넘는 단일 항목은 문장 단위 청크로 나뉜다.
function buildTxtItems(items) {
  if (!$('mergeRows').checked) return items;
  const out = [];
  let group = null;
  let groupCost = 0;
  let pendingBlanks = [];
  const flush = () => {
    if (group) {
      if (group.length === 1) out.push(group[0]);
      else out.push({ group: true, rows: group });
    }
    out.push(...pendingBlanks);
    group = null;
    groupCost = 0;
    pendingBlanks = [];
  };
  for (const item of items) {
    if (!item.source.trim()) { pendingBlanks.push(item); continue; }
    const cost = sendLength(item.source) + MARKER_COST;
    const mergeable = cost <= TXT_REQUEST_LIMIT && !hasMarkerLikeText(item.source);
    if (!mergeable) { flush(); out.push(item); continue; }
    if (group && (groupCost + cost > TXT_REQUEST_LIMIT || group.length >= MERGE_MAX_ROWS)) flush();
    if (!group) group = [];
    group.push(item);
    groupCost += cost;
  }
  flush();
  return out;
}

// 이어하기(0.5.11): 이미 번역이 저장된 항목을 걸러낸다. 묶음은 "모든 행이
// 저장된" 경우에만 걸러낸다 — 일부만 저장된 묶음은 남은 행째로 다시 묶여
// 번역된다(이미 저장된 행은 새 번역으로 덮어 쓰여 진행 결과는 동일하다).
// 빈 줄 항목은 번역된 적이 없으므로 항상 남아 실행 루프의 빈 줄 건너뛰기를
// 그대로 통과한다.
function filterUnfinishedItems(items, done) {
  if (!done || !done.size) return items;
  return items.filter(it => !(it.group
    ? it.rows.every(row => done.has(row.rowIndex))
    : done.has(it.rowIndex)));
}

// 홑낫표 「」(및 흔한 변형 코드포인트인 반각 ｢｣)는 GT가 마커를 깨거나
// 문장을 재배치하게 만드는 대표 원인 문자다(잘림 게이트·재묶음 배제 사유).
// 0.5.1부터 모든 전송 경로에서 텍스트를 Google 입력란에 올리기 직전에 한 쌍을
// straight quote "로 바꿔 보낸다 — GT는 따옴표를 안정적으로 보존하므로
// 번역문에 "가 남는다. quoteBalance가 straight "를 무시하도록 설계되어
// 있으므로(방향성 없는 문자) 잘림 검사의 열림-닫힘 균형과도 충돌하지 않는다.
// 0.5.2부터 원본 언어가 ja로 감지된 실행에서만 변환한다 — 「」는 중국어(번체)
// 본문에도 정상적으로 쓰이므로 거기서는 원문을 보존한다. 감지 실패(빈 문자열)
// 역시 변환 없음. 겹낫표 『』는 항상 그대로 보낸다. 변환은 전송 텍스트에만
// 적용되고 TSV 출력의 원문 열은 원본 그대로 보존된다.
function convertCornerQuotes(text) {
  if (sourceLang !== 'ja') return text;
  return text.replace(/[「｢]/g, '"').replace(/[」｣]/g, '"');
}

// 묶음 행 접두 마커 {:0nn}(n은 두 자리 0채움): {:001}.., 40행 상한에서
// {:040}까지. 0.5.0의 <@0nn>은 0.5.3에서 이 형태로 다시 바뀌었다 — 태그형
// 토큰(<...>)은 GT가 본문의 </start> 같은 태그를 자체 내부 플레이스홀더로
// 정규화할 때 같은 <@0nn> 모양으로 바꿔버리는 충돌이 관측됐다(본문 토큰이
// 마커로 둔갑하면 스캐너가 엉뚱한 곳을 자른다). 중괄호+L0 시그니처는 GT가
// 소프트웨어 플레이스홀더({0}, {name}류)로 취급해 통째로 보존하는 경향이
// 있고, 본문 태그가 아무리 변형돼도 이 모양과 겹치지 않는다. 리터럴 0으로
// 세 자리 폭을 고정하면 스캔 정규식과 정렬 검사가 단순해진다(두 자리 숫자
// 하나 캡처). 마커 폭은 예전과 같은 6자라 예산 산정도 그대로 유효하다.
function mergeMarker(n) {
  return '{:0' + String(n).padStart(2, '0') + '}';
}

// Merged requests prefix every row with a {:0nn} placeholder marker and
// convert corner quotes in the row text before sending (convertCornerQuotes).
// Google's output can re-flow the line breaks (a sentence can move onto the
// next visual line), so the result must never be split by line count: the
// markers are scanned in order instead, and each row gets exactly the text
// between its marker and the next one.
function buildMergedText(rows) {
  return rows.map((row, i) => mergeMarker(i + 1) + convertCornerQuotes(row.source)).join('\n');
}

// Split a translated merged result back into per-row strings. Returns null
// when the marker scan cannot complete (a marker missing or out of order —
// salvageMergedPrefix then rescues the healthy prefix from the failed result).
// Empty segments ARE returned: they mean Google dropped a row's translation
// while the surrounding markers stayed put, so the caller detects them with
// findMissingSegments and recovers only the dropped rows.
function splitMergedTranslation(translation, rowsCount) {
  if (!translation || !rowsCount) return null;
  // Normalize the variations Google can introduce: full-width digits and
  // brackets, plus a missing or shortened @* prefix before the bracket.
  const normalized = normalizeMarkerText(translation);
  for (const strict of [true, false]) {
    const segments = scanMarkerSpans(normalized, rowsCount, strict);
    if (segments) return segments;
  }
  return null;
}

// --- 누락(빈 세그먼트) 감지 ---
// 마커 스캔이 성공해도 구글이 행을 통째로 빼먹으면(두 마커가 붙어 나오거나
// 행이 건너뛰어짐) 해당 세그먼트가 공백뿐으로 돌아온다. 감지 기준은
// "번역문이 공백뿐" 하나뿐이다 — 길이 비교나 원문 에코 검사는 정상 번역을
// 오탐하기 쉬워(숫자·인명·언어쌍 차이) 의도적으로 넣지 않는다. 반환값은
// 누락된 세그먼트의 인덱스 배열(원래 행 순서).
function findMissingSegments(segments) {
  const missing = [];
  segments.forEach((segment, index) => {
    if (!segment || !segment.trim()) missing.push(index);
  });
  return missing;
}

// content.js의 protectBackslashEscapes가 치환한 뒤의 정확한 길이. 이스케이프
// 2자(`\t` 등)는 토큰 10자로 늘고, `\n`은 단일 요청에서는 실제 개행 1자로 줄지만
// 묶음 배치(newlineAsToken=true)에서는 행 구분자 보호 규칙에 따라 토큰 10자가
// 된다. 끝의 홀로 남은 `\`도 토큰이 된다. escapeExtra가 예산용 보수 추정이라면
// 이 함수는 오프셋 매핑용 정확한 값이다.
function protectedLength(text, newlineAsToken) {
  let len = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') { len++; continue; }
    if (i + 1 < text.length) {
      len += text[i + 1] === 'n' && !newlineAsToken ? 1 : ESCAPE_TOKEN_WIDTH;
      i++;
    } else {
      len += ESCAPE_TOKEN_WIDTH;
    }
  }
  return len;
}

// Map failed escape-token source offsets back to the row that contained them.
// Offsets are measured in the PROTECTED string that content.js actually
// translated — the row spans must therefore use the protected length too.
// Measuring raw lengths would shift every window after a row whose escapes
// expanded, and the corrupted row would escape detection (its invalid token
// would be saved verbatim). 행이 2개 이상이면 묶음 배치이고 요청 텍스트에 행
// 구분 실제 개행이 존재하므로, content.js는 `\n` 이스케이프도 토큰으로 보호한다.
function findInvalidEscapeRows(rows, invalidOffsets) {
  const invalid = new Set();
  if (!Array.isArray(invalidOffsets) || !invalidOffsets.length) return invalid;
  const newlineAsToken = rows.length > 1;
  let cursor = 0;
  rows.forEach((row, index) => {
    const marker = mergeMarker(index + 1);
    const source = convertCornerQuotes(row.source);
    const start = cursor + marker.length;
    const end = start + protectedLength(source, newlineAsToken);
    if (invalidOffsets.some(offset => offset >= start && offset < end)) invalid.add(index);
    cursor = end + 1; // newline between merged rows
  });
  return invalid;
}

// --- 마커 스캔 공용 도우미 ---

// 마커를 읽기 전에 정규화하는 변형: 구글이 넣는 전각 숫자·괄호·꺾쇠·중괄호·
// Ｌ·＠＊와 복귀 개행.
function normalizeMarkerText(text) {
  return text
    .replace(/\r/g, '')
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/[［\[]/g, '[').replace(/[］\]]/g, ']')
    .replace(/[＜]/g, '<').replace(/[＞]/g, '>')
    .replace(/[｛]/g, '{').replace(/[｝]/g, '}')
    .replace(/[：]/g, ':')
    .replace(/[＠]/g, '@').replace(/[＊]/g, '*');
}

// 묶음 행 마커 {:0nn}(예: {:001})을 찾는 정규식. 엄격 스캔은 마커가 그대로
// 보존된 형태만 받는다. 관대한 스캔은 GT가 중괄호를 떼어내거나 마커 안에
// 공백을 넣거나 리터럴 0을 하나 깎은({:01}) 변형도 받는다. 중괄호 없는
// 맨바닥 L0nn(L001, LEVEL02 같은 본문과 형태가 겹치는 토큰 포함)도 마커로
// 받는데, hasMarkerLikeText가 같은 형태의 본문을 미리 걸러 묶음에서 빼므로
// 스캔이 본문을 마커로 오인할 일이 없다(과잉 제외 — 그런 행은 개별 번역).
function markerScanRegExp(strict) {
  return strict
    ? /\{:0(\d{2})\}/g
    : /\{\s*:\s*0?(\d{2})\s*[}>]?/g;
}

// Marker-shaped token still present inside a recovered segment: Google
// moved, duplicated or reordered a marker, so the inferred cut positions
// cannot be trusted and the caller falls back instead of risking that a
// row receives another row's text. Rows with marker-like text never enter
// a merged batch (hasMarkerLikeText), so every token here is the addon's.
function markerTokenRegExp() {
  return /\{\s*:\s*0?\d{2,3}\s*[}>]?/;
}

// firstExpected부터 순서대로 마커를 찾아 절단 위치를 모은다. 현재 기대 번호가
// 아닌 번호 토큰은 본문으로 취급해 건너뛴다. 기대 마커가 하나라도 없으면
// 거기서 멈춘다 — 완전 여부와 지금까지의 절단을 함께 돌려준다(구조 저장이
// 부분 결과를 그대로 쓴다).
function scanCutsUntil(text, rowsCount, firstExpected, strict) {
  const re = markerScanRegExp(strict);
  re.lastIndex = 0;
  const cuts = [];
  let expected = firstExpected;
  while (expected <= rowsCount) {
    const m = re.exec(text);
    if (!m) return { cuts, complete: false };
    if (Number(m[1]) !== expected) continue;
    cuts.push({ markerStart: m.index, after: m.index + m[0].length });
    expected++;
  }
  return { cuts, complete: true };
}

// Newlines inside a span are Google re-flowing sentences; a TSV cell must
// stay a single line, so they collapse to a space.
function collapseSegment(s) {
  return s.replace(/[\r\n\t]+/g, ' ').trim();
}

// 절단 위치들 사이의 텍스트를 세그먼트로 만든다. 마지막 구간은 text 끝까지
// 이어진다 — 완전 스캔에서는 그것이 마지막 행의 번역이 맞다.
function buildMarkerSegments(text, cuts) {
  return cuts.map((cut, i) => {
    const end = i + 1 < cuts.length ? cuts[i + 1].markerStart : text.length;
    return collapseSegment(text.slice(cut.after, end));
  });
}

// Scan the text for the {:0nn} markers 1..rowsCount in order and return the
// text span between each marker and the next. A token that looks like a
// marker but carries a different number is treated as content and skipped,
// so game text like "[12]" inside a row cannot break the alignment.
function scanMarkerSpans(text, rowsCount, strict) {
  const direct = scanCutsUntil(text, rowsCount, 1, strict);
  if (direct.complete) {
    // 빈 세그먼트를 여기서 실패로 바꾸지 않는다. 구글이 한 행의 번역을
    // 통째로 빼먹어도 이웃 행들의 구간은 실제 마커로 닫혀 있어 여전히 옳다 —
    // 호출부의 findMissingSegments + 복구 사다리가 건강한 행은 모두 저장하고
    // 빠진 행만 다시 번역한다. 마커가 옮겨 붙어 세그먼트가 비었다면 어차피
    // 순서 스캔이 깨져 여기까지 오지 않는다. 마커형 토큰이 세그먼트 안에
    // 남아 있으면 그대로 본문이다: 기대 마커가 전부 순서대로 발견된 상태에서는
    // 번호가 다른 토큰은 설계상 텍스트로 취급한다(게임 본문의 [12]가 정렬을
    // 깨지 않는다).
    return buildMarkerSegments(text, direct.cuts);
  }
  // Google occasionally drops the very first marker token ({:001} standing
  // at the start of the input): the result then begins directly with row 1's
  // translation and the strict scan finds no marker 1. Markers 2..rowsCount
  // must still be present and in order; the text before marker 2 is row 1's
  // translation by construction. Only a missing FIRST marker is recoverable
  // — a missing marker anywhere else stays a hard failure.
  const recovered = rowsCount >= 2
    ? scanCutsUntil(text, rowsCount, 2, strict)
    : { cuts: [], complete: false };
  if (recovered.complete) {
    const segments = [
      collapseSegment(text.slice(0, recovered.cuts[0].markerStart)),
      ...buildMarkerSegments(text, recovered.cuts)
    ];
    // The recovery infers a cut that no marker confirms, so it is held to a
    // stricter standard than the direct path: empty segments and surviving
    // marker tokens both send the group back to the safe fallback path.
    if (segments.some(s => !s) || segments.some(s => markerTokenRegExp().test(s))) return null;
    diagLeadingRecoveries++;
    return segments;
  }
  return null;
}

// 완전 스캔이 실패한 묶음 결과에서 구조할 수 있는 선행 구간을 뽑는다(0.4.0).
// 첫 불일치(없거나 건너뛴 마커) 앞까지는 양쪽 경계가 모두 "발견된 실제 마커"로
// 닫힌 세그먼트라 완전 스캔 성공분과 동일한 신뢰 조건을 가진다 — 이 구간은
// 그대로 저장하고 꼬리만 재번역한다(다시 번역하는 묶음에서 빼는 것). 검증:
// 세그먼트가 비어 있거나(행이 통째로 빠졌거나 마커가 옮겨 붙었거나) 내부에
// 마커형 토큰이 남으면(마커 이동·복제 서명) 그 지점 앞까지만 채택한다.
// 선두 마커({:001}) 유실은 가장 흔히 관측된 실패 형태라 특별 처리한다 — 마커 2가
// 발견되면 그 앞 텍스트가 행 1의 번역임이 구조상 확실하다. 반환값은
// null(구조 불가) 또는 { segments, inferredFirst }.
function salvageMergedPrefix(translation, rowsCount) {
  if (!translation || !rowsCount) return null;
  const normalized = normalizeMarkerText(translation);
  const token = markerTokenRegExp();
  const segmentClean = s => !!s && !token.test(s);
  const prefixScan = firstExpected => {
    let scan = scanCutsUntil(normalized, rowsCount, firstExpected, true);
    if (!scan.complete) {
      // 엄격 스캔이 일찍 멈췄다면 접두어가 짧아진 마커 뒤쪽이 살아 있을 수
      // 있다 — 관대한 스캔이 더 멀리 가면 그 결과를 쓴다.
      const relaxed = scanCutsUntil(normalized, rowsCount, firstExpected, false);
      if (relaxed.cuts.length > scan.cuts.length) scan = relaxed;
    }
    return scan;
  };
  const adopt = (segments, inferredFirst) => {
    // 첫 오염(빈 세그먼트 또는 마커 토큰 잔존) 앞까지만 채택한다.
    const bad = segments.findIndex(s => !segmentClean(s));
    const good = bad === -1 ? segments : segments.slice(0, bad);
    return good.length ? { segments: good, inferredFirst } : null;
  };
  const scan = prefixScan(1);
  if (scan.cuts.length) {
    // 불완전 스캔의 마지막 구간은 끝이 열려 있다(뒤 행들이 경계 없이 이어져
    // 있다) — 모든 절단으로 구간을 만든 뒤 마지막 구간만 버려 양쪽이 닫힌
    // 구간만 채택한다. 절단을 제거하면 그 절단을 끝 경계로 쓰던 닫힌 구간까지
    // 사라지므로 절단은 그대로 둔다.
    const segments = buildMarkerSegments(normalized, scan.cuts);
    if (!scan.complete) segments.pop();
    return adopt(segments, false);
  }
  // 선두 마커 유실 모드: 마커 2부터 스캔해 행 1을 유추한다.
  if (rowsCount < 2) return null;
  const rest = prefixScan(2);
  if (!rest.cuts.length) return null;
  const inferred = collapseSegment(normalized.slice(0, rest.cuts[0].markerStart));
  const segments = [inferred, ...buildMarkerSegments(normalized, rest.cuts)];
  if (!rest.complete) segments.pop();
  return adopt(segments, true);
}

// Split text into sentence pieces at sentence-ending punctuation. CJK enders
// (。！？…) always end a sentence; Latin enders (.!?) only when followed by
// whitespace or the end of the text, so decimals like "1.5" stay intact.
// Pieces concatenate back to the original text exactly.
function splitSentences(text) {
  const closers = '」』）〉》】〕"\'”’';
  const re = new RegExp(
    '[。．！？!?…]+[' + closers + ']*|[.!?]+[' + closers + ']*(?=\\s|$)',
    'g'
  );
  const pieces = [];
  let last = 0;

  for (const m of text.matchAll(re)) {
    const end = m.index + m[0].length;
    if (end > last) pieces.push(text.slice(last, end));
    last = end;
  }

  if (last < text.length) pieces.push(text.slice(last));
  return pieces;
}

// Split a single oversized text (longer than one request can hold) into
// chunks that each pack as many whole sentences as fit within maxChars.
// Returns null when the text fits a single request and needs no splitting.
// Each part carries the separator that belongs between the translated
// pieces: whitespace at the original cut becomes a space, a mid-sentence
// hard cut glues the pieces back directly.
function splitLargeText(text, maxChars, measure = s => s.length) {
  if (measure(text) <= maxChars) return null;
  const chunks = [];
  let current = '';
  for (const piece of splitSentences(text)) {
    if (current && measure(current) + measure(piece) > maxChars) {
      chunks.push(current);
      current = piece;
    } else {
      current += piece;
    }
  }
  if (current) chunks.push(current);
  const parts = [];
  for (let i = 0; i < chunks.length; i++) {
    const joiner = i + 1 < chunks.length && /^\s/.test(chunks[i + 1]) ? ' ' : '';
    if (measure(chunks[i]) <= maxChars) {
      parts.push({ text: chunks[i], joiner });
      continue;
    }
    // A single sentence longer than the budget: hard-split so every request
    // still fits the input limit.
    // 측정 함수가 길이를 부풀리는 경우(이스케이프 확장)를 감안해 조각 크기를 줄인다.
    const step = Math.max(200, maxChars - (measure(chunks[i]) - chunks[i].length));
    for (let j = 0; j < chunks[i].length; j += step) {
      const lastPiece = j + step >= chunks[i].length;
      parts.push({ text: chunks[i].slice(j, j + step), joiner: lastPiece ? joiner : '' });
    }
  }
  return parts;
}

// --- 번역 잘림 검사 (의도적으로 아주 좁은 범위에서만 동작) ---
// 검사는 대상 언어가 ko이고, 원문에 … 「 」 〜 ― 『 』 (및 흔한 변형 코드포인트
// ～ —) 가 있을 때만 실행된다. 그 외의 모든 행은 어떤 추가 검사도 없이 그대로
// 저장된다. 검사 내용은 인용 괄호 균형 하나뿐이다: Google이 번역 꼬리를 잘라
// 버리면 열린 괄호가 닫히지 않은 채 남으므로, 번역문의 "열림-닫힘 불균형"이
// 원문보다 심하면 잘린 것으로 본다. 원문 자체가 여러 행에 걸쳐 괄호가 안
// 맞는 경우(다음 행에서 닫힘)까지 감안해 원문 불균형과 비교한다.
const TRUNCATION_GATE_RE = /[…「」〜―『』～—]/;

function needsTruncationCheck(source) {
  return targetLang === 'ko' && TRUNCATION_GATE_RE.test(source);
}

// Directional quote chars only. Straight " is ignored because it carries no
// direction — Google renders 「」 as either style, and counting a
// directionless char as an opener would flag every healthy translation.
function quoteBalance(text) {
  let balance = 0;
  for (const ch of text) {
    if (ch === '「' || ch === '『' || ch === '“') balance++;
    else if (ch === '」' || ch === '』' || ch === '”') balance--;
  }
  return balance;
}

function looksTruncated(source, translation) {
  return quoteBalance(translation) > quoteBalance(source);
}

// --- 원문 잔여 검사 (0.5.12) ---
// 구글 번역은 긴 다중 행 묶음에서 중간 행을 "부분 번역"으로 돌려보낼 수 있다 —
// 세그먼트가 비어 있지 않은데 번역문 안에 원문 언어가 그대로 섞여 있는 형태
// (한국어 번역물에 プレミアム・モジュール 같은 일본어 덩어리). 완전히 빠진 행은
// 누락 감지(findMissingSegments)로 복구되지만, 부분 번역은 그동안 감지 없이
// 그대로 저장됐다. 감지는 원문 언어의 글자만 본다: 한국어 번역물에 가나가,
// 일본어 번역물에 한글이 나오는 일은 사실상 없으므로 오탐 위험이 없다. 라틴
// 문자(영어) 원문은 정상 번역에도 고유명사·버전 표기로 남으므로(「Good」「v1.6」)
// 검사하지 않는다 — 길이 비교를 넣지 않기로 한 것과 같은 이유다.
const SOURCE_KANA_RE = /[\u3041-\u30FF]/;
const SOURCE_HANGUL_RE = /[\uAC00-\uD7A3]/;
function sourceRemnantStats(text) {
  const re = sourceLang === 'ja' ? SOURCE_KANA_RE
    : sourceLang === 'ko' ? SOURCE_HANGUL_RE : null;
  if (!re) return null;
  let longest = 0, count = 0, run = 0;
  for (const ch of text) {
    if (re.test(ch)) { run++; count++; if (run > longest) longest = run; }
    else run = 0;
  }
  return { longest, count };
}
function sourceRemnantScore(text) {
  const stats = sourceRemnantStats(text);
  return stats ? stats.count : 0;
}
// 길게 이어진 잔여는 3자면 충분하고, 흩어진 잔여는 5자부터 본다.
function hasSourceRemnant(text) {
  const stats = sourceRemnantStats(text);
  return !!stats && (stats.longest >= 3 || stats.count >= 5);
}
// 원문 잔여가 적은 쪽을 고른다. 점수가 같으면 기존 규칙(재번역이 여전히 잘리면
// 원래 결과 유지)을 따른다. 잔여 점수 비교가 먼저오는 이유: 재번역이 원래
// 결과보다 잔여를 더 가져오면 그대로 저장하는 실수를 막기 위함이다.
function pickBetterSegment(source, original, retry) {
  const a = sourceRemnantScore(original), b = sourceRemnantScore(retry);
  if (a !== b) return b < a ? retry : original;
  return looksTruncated(source, retry) ? original : retry;
}
// 재묶음 복구 경로용: 잔여 세그먼트를 비워 stillMissing에 넣으면 기존 개별
// 복구 사다리가 그 행을 재번역한다.
function flagRemnantSegments(segs, missing) {
  let flagged = 0;
  segs.forEach((s, i) => {
    if (s && hasSourceRemnant(s)) { segs[i] = ''; flagged++; missing.push(i); }
  });
  return flagged;
}

// 본문 안에 스캐너가 마커로 받아들일 수 있는 형태(구형 게임 마커 @*[n]·@[n]·
// *[n], 구 묶음 마커 <@nn>·관대 스캔이 받아들이는 @nn, 0.5.3 묶음 마커
// {:0nn}·관대 스캔이 받아들이는 맨바닥 L0nn — 전각 변형 포함)가 있는 행이다.
// 그 번호가 스캔 시점의 기대 번호와 우연히 같으면 스캐너가 본문을
// 진짜 마커로 잘라 이후 행들이 서로의 번역을 받게 되므로, 이런 행은 절대
// 묶거나 재묶지 않고 개별 요청으로 번역한다. 개별 요청에는 마커를 접두하지
// 않으므로 본문이 그대로 보존된다.
function hasMarkerLikeText(source) {
  // splitMergedTranslation이 정규화하는 전각 숫자/괄호/꺾쇠/중괄호를 같은
  // 기준으로 본다.
  const normalized = source
    .replace(/\r/g, '')
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/[［\[]/g, '[').replace(/[］\]]/g, ']')
    .replace(/[＜]/g, '<').replace(/[＞]/g, '>')
    .replace(/[｛]/g, '{').replace(/[｝]/g, '}')
    .replace(/[：]/g, ':')
    .replace(/[＠]/g, '@').replace(/[＊]/g, '*');
  // 관대 스캔이 받아들이는 두 마커 계열(@뒤 두세 자리, L 뒤 두세 자리 —
  // 중괄호 유무 무관)의 본문은 사전에 걸러 묶음에서 빠진다. L 계열은
  // LEVEL02·HTML01 같은 영문 코드와도 겹치므로 과잉 제외가 늘어나지만, 그런
  // 행은 개별 번역되어 안전하다. <nn>처럼 @ 없는 꺾쇠 번호와 {nn}처럼 L 없는
  // 중괄호 번호는 어느 스캔도 마커로 치지 않으므로 걸러지지 않는다.
  return /(?:@[*]?|[*])\s*\[\s*\d+\s*\]|<\s*@\s*\d{1,3}\s*>?|@\s*\d{2,3}|\{\s*:\s*0?\d{2,3}\s*[}>]?/.test(normalized);
}

// Google은 번역 대기 중 입력란을 재작성할 수 있어(입력 변형 감지 진단 참조)
// 개별 요청으로 보낸 행의 맨 앞 게임 마커(@*[5]류)가 번역문에서 사라질 수
// 있다. 원문이 그런 토큰으로 시작하고 번역문 어디에도 없을 때만 원문의 토큰을
// 그대로 되살린다. Google이 토큰을 다른 위치에 남겨 두었다면 복제를 피하기
// 위해 건드리지 않는다. 묶음에 들어가는 행은 hasMarkerLikeText로 걸러져 본문에
// 마커형 텍스트가 없으므로 묶음 분할 세그먼트에는 적용될 일이 없다.
function restoreLeadingMarker(source, translated) {
  const normalize = s => s
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/[［\[]/g, '[').replace(/[］\]]/g, ']')
    .replace(/[＠]/g, '@').replace(/[＊]/g, '*');
  // 정규화는 전각→반각 1:1 치환이라 길이가 보존되므로, 정규화 문자열에서
  // 찾은 토큰 범위를 원문에 그대로 적용해 원래 글리프를 복원한다.
  const m = normalize(source).match(/^\s*(?:[@＠][*＊]?|[*＊])\s*\[\s*\d+\s*\]/);
  if (!m) return translated;
  const token = source.slice(m.index, m.index + m[0].length).trim();
  if (normalize(translated).includes(normalize(token))) return translated;
  return token + translated;
}

// 마커가 깨진 묶음의 재시도 계획. … 「 」 〜 ― 『 』 계열 문자가 있는 행은
// 구글이 마커를 깨뜨리거나 문장을 재배치하게 만드는 원인인 경우가 많아
// 개별 요청으로 보내고, 본문에 마커 형태 텍스트가 있는 행도 재묶음 스캔을
// 어긋나게 만들 수 있어 개별 요청으로 보낸다. 나머지 행은 다시 묶어 요청
// 1회로 번역하되, 그 재묶음마저 스캔에 실패하면 절반씩 나눠 다시 시도한다
// (적응 분할 — 묶음은 요청 예산(3,200자 / 60행) 안에서 만들어졌으므로 그
// 부분 집합도 항상 한 요청에 들어간다). 이 분할은 마커 손상 위험 기준이므로
// 대상 언어와 무관하게 문자 유무만으로 나눈다 (잘림 "검사"의 ko 게이트와
// 다르다).
function planMarkerFallback(rows) {
  const specialRows = [], cleanRows = [];
  for (const row of rows) {
    (TRUNCATION_GATE_RE.test(row.source) || hasMarkerLikeText(row.source)
      ? specialRows : cleanRows).push(row);
  }
  return { specialRows, cleanRows, remerge: cleanRows.length >= 2 };
}

// 번역문을 저장하는 단일 지점. TSV는 번역 열에, TXT는 원문 줄/문단 위치에
// 쓴다. 묶음 복구 경로 전체가 같은 함수를 쓰므로 TXT도 TSV와 같은 마커 분리,
// 누락 복구, 적응 분할 안전장치를 그대로 얻는다.
function setTranslation(item, translated) {
  if (fileType === 'txt') applyTxtTranslation(item, translated);
  else rows[item.rowIndex][1] = translated;
}

function applyTxtTranslation(item, translated) {
  const indices = item.partIndices;
  if (!indices.length) return;
  // Collapse the translated paragraph into its first source line. Remove only
  // the original internal line breaks; separators after the paragraph remain.
  txtParts[indices[0]] = translated;
  for (let i = 1; i < indices.length; i++) {
    for (let part = indices[i - 1] + 1; part <= indices[i]; part++) txtParts[part] = '';
  }
  const firstRow = txtLinePartIndices.indexOf(indices[0]);
  if (firstRow >= 0) { rows[firstRow][0] = translated; txtDoneRows.add(firstRow); }
  for (let i = 1; i < indices.length; i++) {
    const rowIndex = txtLinePartIndices.indexOf(indices[i]);
    if (rowIndex >= 0) { rows[rowIndex][0] = ''; txtDoneRows.add(rowIndex); }
  }
}

$('fileInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  // 실행 중에 rows/workItems를 교체하면 진행 중인 러너가 새 rows의 엉뚱한
  // 인덱스에 번역을 쓰게 된다. 실행 중 로딩은 막고 이유를 알려준다.
  if (running) { setStatus(msg('statusFileIgnoredRunning'), true); return; }
  try {
    const text = await file.text();
    fileType = /\.txt$/i.test(file.name) ? 'txt' : 'tsv';
    if (fileType === 'txt') {
      const parsed = parseTXT(text);
      rows = parsed.rows;
      pristineRows = parsed.rows.map(row => [...row]);
      txtParts = parsed.parts;
      txtLinePartIndices = parsed.linePartIndices;
      txtDoneRows = new Set();
      fileName = file.name.replace(/\.txt$/i, '') + '_translated.txt';
      // 이어하기(0.5.11): TXT에서 건너뛰기는 "이미 번역이 저장된 줄 건너뛰기"
      // 동작을 하고, 기본으로 켜 둔다 — 실패로 멈춘 실행 뒤 다시 시작하면
      // 번역된 부분은 유지되고 남은 부분만 번역된다.
      $('skipFilled').disabled = false;
      $('skipFilled').checked = true;
      $('mergeRows').disabled = false;
      $('mergeRows').checked = true;
      $('paragraphOption').hidden = false;
      $('skipFilledText').textContent = msg('skipFilledTxtMode');
      $('saveBtn').textContent = msg('saveBtnTxt');
    } else {
      rows = parseTSV(text);
      pristineRows = [];
      txtDoneRows = new Set();
      txtParts = null;
      txtLinePartIndices = [];
      fileName = file.name.replace(/\.tsv$/i, '') + '_translated.tsv';
      $('skipFilled').disabled = false;
      $('mergeRows').disabled = false;
      $('paragraphOption').hidden = true;
      $('paragraphMode').checked = false;
      $('skipFilledText').textContent = msg('skipFilledDefault');
      $('saveBtn').textContent = msg('saveBtnTsv');
    }
    workItems = buildWorkItems();
    $('paragraphMode').disabled = false;
    completed = failed = skipped = processed = 0;
    $('fileInfo').textContent = msg('fileLoadedInfo', file.name, rows.length,
      fileType === 'txt' ? msg('unitLines') : msg('unitRows'));
    $('current').textContent = msg('fileReady');
    render();
    setStatus(msg('statusFileLoaded'));
  } catch (e) { setStatus(msg('errFileRead', e.message), true); }
});

$('paragraphMode').addEventListener('change', () => {
  if (fileType !== 'txt' || running || processed > 0) { $('paragraphMode').checked = progressUnit === 'unitParagraphs'; return; }
  workItems = buildWorkItems();
  completed = failed = skipped = processed = 0;
  $('current').textContent = msg($('paragraphMode').checked ? 'modeParagraph' : 'modeLine');
  render();
});

async function activeTranslateTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  let tab = tabs[0];
  if (!tab?.url?.startsWith('https://translate.google.com/')) {
    const candidates = await chrome.tabs.query({ url: 'https://translate.google.com/*' });
    tab = candidates.find(t => t.id != null);
  }
  // The side panel may be opened from any website. Create an active
  // Translate tab if one does not exist, rather than failing the batch job.
  if (!tab?.id) {
    tab = await chrome.tabs.create({ url: 'https://translate.google.com/', active: true });
    if (!tab?.id) throw new Error(msg('errOpenTab'));
  }
  tabId = tab.id;
  // An existing tab keeps its current state: the content script keeps
  // running there and message passing is not affected, so Start does not
  // steal focus from what the user is doing.
  return tabId;
}

async function sendToPage(message) {
  if (tabId == null) await activeTranslateTab();
  // A newly-created tab can finish navigation just before its content script
  // becomes available. Retry only the initial handshake window.
  let lastError;
  for (let attempt = 0; attempt < 24; attempt++) {
    // chrome.tabs.sendMessage는 영원히 pending으로 남을 수 있다: 콘텐트
    // 스크립트는 GTTSV_TRANSLATE에 비동기로 응답하고(리스너가 true 반환),
    // 요청 도중 컨텍스트가 죽으면(GT 탭 이동/리로드, 탭 디스카드) 포트만
    // 닫히고 응답이 없어 프라미스가 끝나지 않는다. 그 대기에 걸린 러너는
    // 영원히 빠져나오지 못하고 running이 true로 고정된다 — render가 시작
    // 버튼을 계속 비활성화하고 파일을 다시 로딩해도 회복되지 않으며 패널을
    // 다시 열 때만 풀렸던 중단 후 먹통의 원인. 모든 대기에 상한을 둔다.
    // Literal backslash escapes are replaced with placeholders in content.js;
    // the complete text is submitted as ONE Google Translate request.
    const perRequestMs = message.timeoutMs || 60000;
    const waitMs = message.type === 'GTTSV_TRANSLATE'
      ? perRequestMs + 45000
      : 15000;
    let timedOut = false;
    try {
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          timedOut = true;
          // The panel watchdog must also stop the still-running content-script
          // operation; otherwise it could finish late and overwrite the next
          // request's input. Fire-and-forget so cancellation cannot extend the
          // timeout path itself.
          chrome.tabs.sendMessage(tabId, { type: 'GTTSV_CANCEL' }).catch(() => {});
          reject(new Error(msg('errResponseTimeout')));
        }, waitMs);
        chrome.tabs.sendMessage(tabId, message).then(
          value => { clearTimeout(timer); resolve(value); },
          error => { clearTimeout(timer); reject(error); }
        );
      });
      // 개별 요청에서 이스케이프 토큰이 유실되면 저장할 수 없다. 묶음 요청은
      // 부분 번역문과 유실 오프셋을 유지해 영향받은 행만 개별 재시도한다.
      if (response?.ok && response.invalidEscapeOffsets?.length && !message.isMergedBatch) {
        return { ...response, ok: false, error: 'ESCAPE_TOKEN_LOST_OR_CHANGED' };
      }
      // 결과 확정 시점에 입력란이 우리가 보낸 텍스트와 다르면 Google이 번역
      // 대기 중에 입력란을 재작성한 것이다(선두 마커 유실의 관찰된 원인).
      if (response?.ok && response.inputChanged) diagInputChanges++;
      return response;
    } catch (error) {
      lastError = error;
      if (timedOut) break;
      if (attempt === 23) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError || new Error(msg('errNoCommunication'));
}

async function prepareTranslateTab() {
  try {
    const existing = await chrome.tabs.query({ url: 'https://translate.google.com/*' });
    if (existing.some(tab => tab.id != null)) {
      setStatus(msg('statusTabFound'));
      return;
    }
    // 애드온이 번역 페이지를 열 때는 항상 활성 탭으로 연다.
    const tab = await chrome.tabs.create({ url: 'https://translate.google.com/', active: true });
    tabId = tab.id;
    setStatus(msg('statusTabOpened'));
  } catch (error) {
    setStatus(msg('errOpenPageAuto', error.message), true);
  }
}

async function waitWhilePaused() {
  while (paused && !stopRequested) await new Promise(resolve => setTimeout(resolve, 200));
}

$('startBtn').addEventListener('click', async () => {
  // 조용히 무시하면 "버튼이 죽었다"고 느껴진다. 실행 중이면 이유를 알려준다
  // (중단 직후에는 현재 항목 마무리 동안 running이 잠시 true로 남는다).
  if (running) { setStatus(msg('statusStillRunning'), true); return; }
  if (!rows.length) return;
  try {
    await activeTranslateTab();
    const info = await sendToPage({ type: 'GTTSV_PAGE_INFO' });
    if (!info?.hasInput) throw new Error(msg('errNoInputBox'));
    $('sourceLang').textContent = info.source || msg('langNotDetected');
    $('targetLang').textContent = info.target || msg('langNotDetected');
    targetLang = info.target || '';
    sourceLang = info.source || '';
    if (!info.source || !info.target) {
      setStatus(msg('statusLangUnknown'));
    }
  } catch (e) { setStatus(e.message, true); return; }

  running = true; paused = false; stopRequested = false; haltedOnError = false;
  $('startBtn').disabled = true; $('pauseBtn').disabled = false; $('stopBtn').disabled = false;
  const delay = Number($('delay').value);
  // 루프 밖으로 예외가 새어 나가도 아래 finally의 정리가 반드시 실행되게
  // 감싼다. 정리가 건너뛰어지면 running이 true로 남아 render가 시작 버튼을
  // 계속 비활성화하고 파일을 다시 로딩해도 시작이 불가능하다 — 패널을 다시
  // 열 때만 회복됐던 중단 후 먹통의 한 원인. 본문 들여쓰기는 기존 그대로.
  try {
  // 이어하기(0.5.11): TXT는 파싱 직후의 원본 복사본에서 항목을 다시 만든다 —
  // 지난 실행이 rows와 txtParts를 바꾸기 때문이다(줄 모드는 번역된 줄이 원문이
  // 되고, 문단 모드는 문단 구조가 붕괴한다). 건너뛰기가 켜져 있으면 이미 번역이
  // 저장된 항목을 걸러 남은 부분만 실행한다.
  if (fileType === 'txt' && pristineRows.length) rows = pristineRows.map(row => [...row]);
  workItems = buildWorkItems();
  if (fileType === 'txt' && $('skipFilled').checked) {
    workItems = filterUnfinishedItems(workItems, txtDoneRows);
  }
  runItems = fileType === 'tsv' ? buildTsvItems(workItems) : buildTxtItems(workItems);
  // 오류 안전 중단이나 중단 버튼으로 마친 실행의 카운터(processed/completed/
  // failed/skipped)가 남아 있으면, 다시 시작한 실행이 그 위에 더해져 진행 수가
  // 실제 행 수를 초과한다. 다시 시작은 항상 새 실행이므로 0으로 되돌린다.
  // 건너뛰기가 켜져 있으면 이미 채워진 행은 skipped로 처리되어 사실상
  // 중단 지점부터 이어서 진행된다.
  completed = failed = skipped = processed = 0;
  const mergedGroups = runItems.filter(it => it.group).length;
  setStatus(mergedGroups
    ? msg('statusStartedMerged', runItems.length, mergedGroups)
    : msg('statusStarted'));
  $('paragraphMode').disabled = true;
  $('mergeRows').disabled = true;
  // 항목 단위 실패 보고(0.5.11): 실패해도 실행은 계속된다. 실패한 행 수는
  // 각 항목의 저장 수(savedThisItem)와 행 수의 차이로 항목마다 한 번만 집계하고,
  // 여기서는 화면에 오류를 남긴다. 큰 파일에서 요청 하나의 일시적 실패(시간
  // 초과·통신 오류)가 뒤의 전부를 번역하지 못하게 남기던 안전 중단을 없앤다 —
  // 실패한 행은 다시 실행(이어하기)에서 재시도된다.
  const reportFailure = message => setStatus(message, true);
  // 행 단위 개별 재시도(마커 누락 폴백과 잘림 의심 재번역이 공용). 실패 시
  // 오류를 보고하고 null을 돌려준다 — 호출부는 남은 행을 저장하지 않은 채
  // 넘어가고, 그 행들은 항목 집계에서 실패로 기록된 뒤 실행은 계속된다.
  const translateRowSingle = async row => {
    let single;
    try {
      diagFallbackSingleRows++;
      single = await sendToPage({ type: 'GTTSV_TRANSLATE', text: convertCornerQuotes(row.source), timeoutMs: 60000 });
    } catch (err) {
      reportFailure(msg('errRowRetryStop', msg('rowLabel', row.rowIndex + 1), err.message));
      return null;
    }
    if (!single?.ok) {
      if (single?.error === 'CANCELLED') return null;
      reportFailure(msg('errItemNoResult', msg('rowLabel', row.rowIndex + 1), single?.error || msg('errUnknown')));
      return null;
    }
    // 개별 재시도 결과에도 선행 게임 마커 복원(입력 변형으로 사라질 수 있다).
    return restoreLeadingMarker(row.source, single.translation.replace(/[\r\n]+/g, ' ').trim());
  };
  // 잘림 의심 결과를 한 번만 다시 번역해 본다(게이트: 대상 언어 ko + 원문에
  // … 「 」 〜 ― 『 』 계열 문자 — 아니면 아무 일도 하지 않는다). 재번역이
  // 검사를 통과하면 그 결과를, 아니면 원래 결과를 돌려준다. 검사가 행을
  // 실패 처리하거나 작업을 중단시키지는 않는다.
  const refineTruncated = async (source, text, label) => {
    // 개별 번역 응답을 기다리는 동안 중지됐다면 재시도 요청을 보내지 않는다.
    if (stopRequested) return text;
    // 잘림 의심(대상 언어 ko + 괄호 불균형)과 원문 잔여(0.5.12) 모두 한 번 더
    // 번역해 본다.
    const suspect = (needsTruncationCheck(source) && looksTruncated(source, text)) ||
      hasSourceRemnant(text);
    if (!suspect) return text;
    $('current').textContent = msg('progressTruncRetry', label);
    try {
      const retry = await sendToPage({ type: 'GTTSV_TRANSLATE', text: convertCornerQuotes(source), timeoutMs: 60000 });
      if (retry?.ok) {
        const retryText = retry.translation.replace(/[\r\n]+/g, ' ').trim();
        return restoreLeadingMarker(source, pickBetterSegment(source, text, retryText));
      }
    } catch (_) { /* 재검사 실패는 원래 결과를 유지 */ }
    return text;
  };
  // 저장의 단일 관문(0.5.11): 실행 루프의 모든 저장 경로가 saveRow를 쓴다.
  // savedThisItem은 "이번 항목에서 저장된 행 수" — 항목 처리가 끝나면 행 수와
  // 비교되어 저장하지 못한 행이 실패로 한 번만 집계된다.
  let savedThisItem = 0;
  const saveRow = (row, text) => {
    setTranslation(row, text);
    completed++;
    savedThisItem++;
  };
  // --- 누락·재묶음 복구 도우미 ---
  // onSaved 콜백은 행 하나가 저장될 때마다 호출된다(묶음 줄 진행 표시용).
  // 누락 행 1개를 개별 요청으로 되살려 저장하고 rowIndex를 돌려준다.
  const saveRecovered = async (row, text, onSaved) => {
    saveRow(row, text);
    diagMissingRecovered++;
    if (onSaved) await onSaved();
    return row.rowIndex;
  };
  // 주어진 행들을 개별 요청으로 번역해 저장한다(중단·취소 시 그대로 멈춤).
  // 저장에 성공한 행의 rowIndex 집합을 반환한다.
  const individualRecover = async (rowsList, onSaved) => {
    const handled = new Set();
    for (const row of rowsList) {
      if (stopRequested) break;
      const retry = await translateRowSingle(row);
      if (retry === null) break;
      handled.add(await saveRecovered(row, retry, onSaved));
    }
    return handled;
  };
  // 누락(빈 세그먼트) 행들을 되살린다. 1행이면 개별 1회, 2행 이상이면 한
  // 요청에 다시 묶어 보내고 그 결과에도 누락 검사를 적용한다 — 다시 누락된
  // 행만 개별로. 저장한 행의 rowIndex 집합을 반환한다.
  const recoverMissingRows = async (rowsList, onSaved) => {
    // 중지 요청 뒤에 도우미가 새 요청을 시작하지 않게 한다(그룹 응답과 중지
    // 클릭 사이의 타이밍으로 누락 복구가 중지 후에도 요청 1회를 더 보내는
    // 것을 막는다).
    if (!rowsList.length || stopRequested) return new Set();
    diagMissingDetected += rowsList.length;
    if (rowsList.length === 1) {
      const retry = await translateRowSingle(rowsList[0]);
      return retry === null ? new Set() : new Set([await saveRecovered(rowsList[0], retry, onSaved)]);
    }
    diagRemergeRequests++;
    $('current').textContent = msg('progressMissingRecovery', rowsList.length);
    let segs = null;
    try {
      const response = await sendToPage({
        type: 'GTTSV_TRANSLATE', text: buildMergedText(rowsList), timeoutMs: 120000, isMergedBatch: true
      });
      segs = response?.ok ? splitMergedTranslation(response.translation, rowsList.length) : null;
      if (segs && response.invalidEscapeOffsets?.length) {
        const invalidRows = findInvalidEscapeRows(rowsList, response.invalidEscapeOffsets);
        invalidRows.forEach(index => { segs[index] = ''; });
      }
    } catch (_) { /* 아래 행 단위 복구로 이어진다 */ }
    if (!segs) return individualRecover(rowsList, onSaved);
    const stillMissing = findMissingSegments(segs);
    // 부분 번역(원문 잔여)도 누락으로 취급해 개별 복구로 보낸다(0.5.12).
    flagRemnantSegments(segs, stillMissing);
    const missingSet = new Set(stillMissing);
    const handled = new Set();
    for (let index = 0; index < rowsList.length; index++) {
      if (!missingSet.has(index)) handled.add(await saveRecovered(rowsList[index], segs[index], onSaved));
    }
    if (stillMissing.length) {
      const retried = await individualRecover(stillMissing.map(index => rowsList[index]), onSaved);
      retried.forEach(idx => handled.add(idx));
    }
    return handled;
  };
  // 재묶음이 스캔에 실패했을 때 절반씩 나눠 다시 시도한다(적응 분할). 실패의
  // 원인이 특정 행들의 조합일 때 격리해서, 건강한 절반은 묶음 혜택(요청 절감)
  // 을 유지한다. 2행 이하 조각은 개별 요청이 더 싸므로 해결 집합에 넣지 않아
  // 바깥의 개별 루프가 맡는다. 요청 상한 8조각 — 초과분도 개별로 전환되므로
  // 최악의 총 시도 횟수가 기존(전부 개별)보다 많아지지 않는다.
  const RECOVERY_SPLIT_CAP = 8;
  const recoverBySplitting = async (initialParts, onSaved) => {
    const resolved = new Set();
    const queue = [...initialParts];
    let spent = 0;
    while (queue.length && spent < RECOVERY_SPLIT_CAP && !stopRequested) {
      const part = queue.shift();
      if (part.length <= 2) continue;
      spent++;
      diagRemergeRequests++;
      let segs = null;
      try {
        const response = await sendToPage({
          type: 'GTTSV_TRANSLATE', text: buildMergedText(part), timeoutMs: 120000, isMergedBatch: true
        });
        segs = response?.ok ? splitMergedTranslation(response.translation, part.length) : null;
        if (segs && response.invalidEscapeOffsets?.length) {
          const invalidRows = findInvalidEscapeRows(part, response.invalidEscapeOffsets);
          invalidRows.forEach(index => { segs[index] = ''; });
        }
      } catch (_) { /* 분할 재시도로 이어진다 */ }
      if (!segs) {
        const mid = Math.ceil(part.length / 2);
        queue.push(part.slice(0, mid), part.slice(mid));
        continue;
      }
      const stillMissing = findMissingSegments(segs);
      // 부분 번역(원문 잔여)도 누락으로 취급해 개별 복구로 보낸다(0.5.12).
      flagRemnantSegments(segs, stillMissing);
      const missingSet = new Set(stillMissing);
      for (let index = 0; index < part.length; index++) {
        const row = part[index];
        if (!missingSet.has(index)) {
          saveRow(row, segs[index]);
          resolved.add(row.rowIndex);
          if (onSaved) await onSaved();
        }
      }
      if (stillMissing.length) {
        const retried = await recoverMissingRows(stillMissing.map(index => part[index]), onSaved);
        retried.forEach(idx => resolved.add(idx));
      }
    }
    return resolved;
  };
  let displayIndex = 0;
  diagMergedRequests = diagMarkerFailures = diagRemergeRequests = diagFallbackSingleRows = diagLeadingRecoveries = diagInputChanges = diagMissingDetected = diagMissingRecovered = diagSalvagedRows = 0;
  for (const item of runItems) {
    if (stopRequested) break;
    await waitWhilePaused();
    if (stopRequested) break;
    hideBatchProgress();
    displayIndex++;
    savedThisItem = 0;
    const itemCount = item.group ? item.rows.length : 1;
    const source = item.group ? item.rows[0].source : item.source;
    if (!source.trim() || (fileType === 'tsv' && !item.group && $('skipFilled').checked && item.target.trim())) {
      skipped += itemCount; processed += itemCount; render(); continue;
    }
    $('current').textContent = item.group
      ? msg('progressMerged', processed + 1, processed + itemCount, source.slice(0, 80))
      : msg('progressSingle', displayIndex, itemUnit(), source.slice(0, 100));
    try {
      if (item.group) {
        diagMergedRequests++;
        showBatchProgress(0, item.rows.length);
        const joined = buildMergedText(item.rows);
        // Larger batches stream more lines; keep the timeout generous.
        const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: joined, timeoutMs: 120000, isMergedBatch: true });
        if (!response?.ok) {
          if (response?.error === 'CANCELLED') break;
          reportFailure(msg('errGroupNoResult', processed + 1, processed + itemCount, response?.error || msg('errUnknown')));
        } else {
          const segments = splitMergedTranslation(response.translation, item.rows.length);
          if (segments) {
            // 행 본문 안의 ESC 토큰이 누락/중복되면 해당 행을 비어 있는 세그먼트로
            // 취급한다. 정상 행은 저장하고 문제 행만 기존 복구 루틴으로 재번역한다.
            if (response.invalidEscapeOffsets?.length) {
              const invalidRows = findInvalidEscapeRows(item.rows, response.invalidEscapeOffsets);
              invalidRows.forEach(index => { segments[index] = ''; });
            }
            const missing = findMissingSegments(segments);
            const missingSet = new Set(missing);
            // 잘림 검사를 통과한 행은 그대로 저장하고, 잘림 의심 행만 골라
            // 개별 재번역한다(게이트를 통과한 행에만 검사가 적용된다).
            const suspects = [];
            let batchDone = 0;
            const tickBatch = async () => { showBatchProgress(batchDone, item.rows.length); await yieldToPaint(); };
            for (let index = 0; index < item.rows.length; index++) {
              const row = item.rows[index];
              if (missingSet.has(index)) continue;
              if ((needsTruncationCheck(row.source) && looksTruncated(row.source, segments[index])) ||
                  hasSourceRemnant(segments[index])) {
                suspects.push({ row, segment: segments[index] });
              } else {
                saveRow(row, segments[index]);
                batchDone++;
                await tickBatch();
              }
            }
            if (missing.length) await recoverMissingRows(missing.map(index => item.rows[index]), async () => { batchDone++; await tickBatch(); });
            if (suspects.length) {
              $('current').textContent = msg('progressSuspects', processed + 1, processed + itemCount, suspects.length);
              for (const { row, segment } of suspects) {
                if (stopRequested) break;
                const retry = await translateRowSingle(row);
                if (retry === null) break;
                // 재번역도 여전히 잘림 의심이면 원래 결과를 유지한다.
                saveRow(row, pickBetterSegment(row.source, segment, retry));
                batchDone++;
                await tickBatch();
              }
            }
          } else {
            diagMarkerFailures++;
            // A {:0nn} marker is missing or out of order. Salvage first: rows
            // up to the first mismatch are bounded by real markers on both
            // sides and are as trustworthy as a fully scanned result, so they
            // are saved as-is and only the tail is re-translated (0.4.0).
            // The tail then retries in tiers: (1) rows without the risky
            // punctuation are re-merged into one request; (2) if that scan
            // also fails, the batch is split in half and each half retried
            // (adaptive splitting) down to 2-row pieces — only rows that no
            // merged attempt could cover go one by one. The punctuation rows
            // — the usual trigger for marker mangling — go one by one from
            // the start. No row ever receives another row's text: the
            // salvaged prefix passed the same boundary checks and every
            // merged retry is marker-scanned and missing-checked exactly
            // like the original one.
            const salvage = salvageMergedPrefix(response.translation, item.rows.length);
            const salvagedCount = salvage ? salvage.segments.length : 0;
            if (salvage?.inferredFirst) diagLeadingRecoveries++;
            diagSalvagedRows += salvagedCount;
            const doneRows = new Set();
            const suspects = [];
            let batchDone = 0;
            const tickBatch = async () => { showBatchProgress(batchDone, item.rows.length); await yieldToPaint(); };
            for (let i = 0; i < salvagedCount; i++) {
              const row = item.rows[i];
              // 잘림 검사를 통과한 행은 그대로 저장하고, 잘림 의심 행만 골라
              // 아래에서 개별 재번역한다(성공 경로와 동일 기준).
              if ((needsTruncationCheck(row.source) && looksTruncated(row.source, salvage.segments[i])) ||
                  hasSourceRemnant(salvage.segments[i])) {
                suspects.push({ row, segment: salvage.segments[i] });
              } else {
                saveRow(row, salvage.segments[i]);
                batchDone++;
              }
              doneRows.add(row.rowIndex);
            }
            await tickBatch();
            // 꼬리(첫 불일치 행부터)만 재시도 계획에 넣는다 — 저장된 행은
            // 다시 번역하는 묶음에서 뺀다.
            const { specialRows, cleanRows, remerge } = planMarkerFallback(item.rows.slice(salvagedCount));
            if (remerge && !stopRequested) {
              $('current').textContent = msg('progressFallbackRemerge', processed + 1, processed + itemCount, cleanRows.length, specialRows.length);
              const resolved = await recoverBySplitting([cleanRows], async () => { batchDone++; await tickBatch(); });
              resolved.forEach(idx => doneRows.add(idx));
            } else {
              $('current').textContent = msg('progressFallbackPerRow', processed + 1, processed + itemCount);
            }
            for (const row of item.rows) {
              if (doneRows.has(row.rowIndex)) continue;
              if (stopRequested) break;
              const retry = await translateRowSingle(row);
              if (retry === null) break;
              saveRow(row, await refineTruncated(row.source, retry, msg('rowLabel', row.rowIndex + 1)));
              batchDone++;
              await tickBatch();
            }
            // 구조 저장된 잘림 의심 행: 개별 재번역이 여전히 잘림 의심이면
            // 구조 저장분을 유지한다(성공 경로의 suspects 처리와 동일).
            for (const { row, segment } of suspects) {
              if (stopRequested) break;
              const retry = await translateRowSingle(row);
              if (retry === null) break;
              saveRow(row, pickBetterSegment(row.source, segment, retry));
              batchDone++;
              await tickBatch();
            }
          }
        }
      } else {
        // Text beyond Google's input limit used to fail outright; split it
        // at sentence boundaries and pack as many sentences per request as
        // fit, in order.
        // 전송 텍스트는 홑낫표 변환을 거친다. 청크 분할도 변환 후 텍스트에
        // 대해 수행한다 — straight "는 splitSentences의 closer 목록에 있어
        // 「…」가 "…"로 바뀐 문장 경계에서도 문장이 온전히 잘린다. 원문 변수
        // source는 표시·잘림 검사·선행 마커 복원에 쓰는 원본 그대로 둔다.
        const sendSource = convertCornerQuotes(source);
        const parts = fileType === 'txt'
          ? splitLargeText(sendSource, TXT_REQUEST_LIMIT, txtChunkMeasure)
          : splitLargeText(sendSource, INPUT_SAFE_LIMIT);
        let translated = null;
        if (!parts) {
          const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: sendSource, timeoutMs: 60000 });
          if (!response?.ok) {
            if (response?.error === 'CANCELLED') break;
            reportFailure(msg('errItemNoResult', msg('itemLabel', displayIndex, itemUnit()), response?.error || msg('errUnknown')));
          } else {
            translated = restoreLeadingMarker(source, response.translation.replace(/[\r\n]+/g, ' ').trim());
          }
        } else {
          $('current').textContent = msg('progressLongText', msg('itemLabel', displayIndex, itemUnit()), parts.length);
          const chunkTexts = [];
          let complete = true;
          for (const part of parts) {
            if (stopRequested) { complete = false; break; }
            const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: part.text, timeoutMs: 60000 });
            if (!response?.ok) {
              if (response?.error === 'CANCELLED') { complete = false; break; }
              reportFailure(msg('errItemNoResult', msg('itemLabel', displayIndex, itemUnit()), response?.error || msg('errUnknown')));
              complete = false;
              break;
            }
            chunkTexts.push(response.translation.replace(/[\r\n\t]+/g, ' ').trim());
          }
          if (complete) {
            const joinChunks = texts => texts.map((t, i) => t + parts[i].joiner).join('');
            translated = joinChunks(chunkTexts);
            // 잘림 의심이면 마지막 구간만 한 번 더 번역해 본다(꼬리 잘림 대응).
            if (needsTruncationCheck(source) && looksTruncated(source, translated)) {
              $('current').textContent = msg('progressTailRetry', msg('itemLabel', displayIndex, itemUnit()));
              try {
                const last = parts[parts.length - 1];
                const retry = await sendToPage({ type: 'GTTSV_TRANSLATE', text: last.text, timeoutMs: 60000 });
                if (retry?.ok) {
                  const trial = joinChunks(chunkTexts.slice(0, -1)) +
                    retry.translation.replace(/[\r\n\t]+/g, ' ').trim() + (last.joiner || '');
                  translated = pickBetterSegment(source, translated, trial);
                }
              } catch (_) { /* 잘림 재검사 실패는 원래 결과를 유지 */ }
            }
          } else {
            translated = null;
          }
        }
        // 잘림 검사(단일 요청 경로). 청크 경로는 위에서 마지막 구간 재시도로
        // 자체 처리하므로 여기서는 제외한다.
        if (translated !== null && parts === null) {
          translated = await refineTruncated(source, translated, msg('itemLabel', displayIndex, itemUnit()));
        }
        if (translated !== null) {
          // 청크 결합 결과(꼬리 재시도 포함)에도 선행 마커 복원을 적용한다.
          translated = restoreLeadingMarker(source, translated);
          saveRow(item, translated);
        }
      }
    } catch (e) {
      reportFailure(msg('errGenericStop', msg('itemLabel', displayIndex, itemUnit()), e.message));
    }
    // 저장되지 못한 행을 실패로 집계한다(0.5.11). 사용자 중단 시에는 집계하지
    // 않는다 — 중단으로 저장되지 못한 부분은 실패가 아니라 미처리다.
    if (!stopRequested && itemCount > savedThisItem) failed += itemCount - savedThisItem;
    processed += itemCount; render();
    if (displayIndex < runItems.length && !stopRequested) await new Promise(resolve => setTimeout(resolve, delay));
  }
  } catch (e) {
    // 루프 밖으로 새어 나온 예외: 안전 중단 처리(버튼 복구는 finally가 한다).
    haltedOnError = true; stopRequested = true;
    setStatus(msg('errRunnerCrash', e.message), true);
  } finally {
  running = false; paused = false;
  hideBatchProgress();
  $('startBtn').disabled = false; $('pauseBtn').disabled = true; $('stopBtn').disabled = true;
  $('pauseBtn').textContent = msg('btnPause');
  $('current').textContent = haltedOnError ? msg('currentHalted') : (stopRequested ? msg('currentStopped') : msg('currentDone'));
  if (!haltedOnError) {
    if (failed > 0) {
      // 실패 요약(0.5.11): 실행은 끝까지 진행됐고, 못 번역한 항목 수를 알려준다.
      // 다시 실행(이어하기)하면 번역된 부분은 유지되고 남은 항목만 재시도된다.
      setStatus(msg('statusFinishedWithFailures', failed));
    } else if ($('mergeRows').checked) {
      setStatus(msg('statusMergeDiagnostics', diagMergedRequests, diagMarkerFailures, diagRemergeRequests, diagFallbackSingleRows, diagLeadingRecoveries, diagInputChanges, diagMissingDetected, diagMissingRecovered, diagSalvagedRows));
    } else {
      setStatus(stopRequested ? msg('statusStoppedCanSave') : msg('statusFinished'));
    }
  }
  render();
  }
});

$('pauseBtn').addEventListener('click', () => {
  if (!running) return;
  paused = !paused;
  $('pauseBtn').textContent = paused ? msg('btnResume') : msg('btnPause');
  setStatus(paused ? msg('statusPaused') : msg('statusResumed'));
});

$('stopBtn').addEventListener('click', async () => {
  stopRequested = true; paused = false;
  $('pauseBtn').textContent = msg('btnPause');
  try { await sendToPage({ type: 'GTTSV_CANCEL' }); } catch (_) {}
  setStatus(msg('statusStopRequested'));
});

$('saveBtn').addEventListener('click', () => {
  if (!rows.length) return;
  const content = fileType === 'txt'
    ? '\uFEFF' + txtParts.join('')
    : '\uFEFF' + rows.map(row => `${row[0]}\t${row[1]}`).join('\r\n');
  const blob = new Blob([content], { type: fileType === 'txt' ? 'text/plain;charset=utf-8' : 'text/tab-separated-values;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

render();

// Open Google Translate in a foreground tab when the side panel is opened.
prepareTranslateTab();
