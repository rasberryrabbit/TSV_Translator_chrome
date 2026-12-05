const $ = id => document.getElementById(id);
let rows = [];
let fileName = 'translated.tsv';
let fileType = 'tsv';
let txtParts = null;
let txtLinePartIndices = [];
let workItems = [];
let runItems = [];
let progressUnit = '행';
let running = false;
let paused = false;
let stopRequested = false;
let haltedOnError = false;
let completed = 0, failed = 0, skipped = 0, processed = 0;
let tabId = null;
let targetLang = '';

// TSV merging: consecutive rows are sent as one multi-line request to
// cut the number of Google Translate round-trips. Each row is prefixed with
// a @*[n] marker and the result is split back by scanning those markers, so
// Google re-flowing the line breaks cannot move one row's translation into
// another row. When a marker is missing from the result, the group falls
// back to one request per row. Because the split no longer depends on line
// counts, row length no longer keeps long rows out of the group: consecutive
// rows are packed up to the per-request budget instead of one row per
// request.
const REQUEST_MAX_CHARS = 2200; // per-request source budget. Google's web
                                // input limit is 5,000 chars; the @*[n]
                                // markers add at most ~300 more.
const MERGE_MAX_ROWS = 20;      // max rows per merged request

// A single text beyond Google's input limit cannot be submitted at all.
// It is split at sentence boundaries into chunks that each pack as many
// whole sentences as fit per request, then translated in order — never one
// sentence per request.
const INPUT_SAFE_LIMIT = 2600;

function setStatus(message, error = false) {
  $('status').textContent = message;
  $('status').style.color = error ? '#d93025' : '#5f6368';
}
function render() {
  const total = workItems.length;
  const pct = total ? Math.floor(processed / total * 100) : 0;
  $('percent').textContent = `${pct}%`;
  $('count').textContent = `${processed} / ${total}${progressUnit}`;
  $('progressBar').style.width = `${pct}%`;
  $('doneCount').textContent = `완료 ${completed}`;
  $('failCount').textContent = `실패 ${failed}`;
  $('skipCount').textContent = `건너뜀 ${skipped}`;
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
      progressUnit = '문단';
      return buildTxtParagraphTasks();
    }
    progressUnit = '줄';
    return rows.map((row, index) => ({
      source: row[0],
      partIndices: [txtLinePartIndices[index]]
    }));
  }
  progressUnit = '행';
  return rows.map((row, index) => ({ source: row[0], target: row[1], rowIndex: index }));
}

// Group consecutive rows into merged requests. Empty rows, rows that alone
// fill the request budget, and (when 건너뛰기 is on) already-filled rows
// break the group.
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
    const mergeable = item.source.trim() && item.source.length <= REQUEST_MAX_CHARS && !filled;
    if (!mergeable) { flush(); out.push(item); continue; }
    if (group && (groupChars + item.source.length > REQUEST_MAX_CHARS || group.length >= MERGE_MAX_ROWS)) flush();
    if (!group) group = [];
    group.push(item);
    groupChars += item.source.length;
  }
  flush();
  return out;
}

// Merged requests prefix every row with a @*[n] marker. Google's output can
// re-flow the line breaks (a sentence can move onto the next visual line),
// so the result must never be split by line count: the markers are scanned
// in order instead, and each row gets exactly the text between its marker
// and the next one.
function buildMergedText(rows) {
  return rows.map((row, i) => `@*[${i + 1}]${row.source}`).join('\n');
}

// Split a translated merged result back into per-row strings. Returns null
// when any expected marker is missing, so the caller can retry the whole
// group row by row.
function splitMergedTranslation(translation, rowsCount) {
  if (!translation || !rowsCount) return null;
  // Normalize the variations Google can introduce: full-width digits and
  // brackets, plus a missing or shortened @* prefix before the bracket.
  const normalized = translation
    .replace(/\r/g, '')
    .replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .replace(/[［\[]/g, '[').replace(/[］\]]/g, ']');
  for (const strict of [true, false]) {
    const segments = scanMarkerSpans(normalized, rowsCount, strict);
    if (segments) return segments;
  }
  return null;
}

// Scan the text for the @*[n] markers 1..rowsCount in order and return the
// text span between each marker and the next. A bracketed number that is
// not the marker currently expected is treated as content and skipped, so
// game text like "[12]" inside a row cannot break the alignment.
function scanMarkerSpans(text, rowsCount, requireAt) {
  // Full-width ＠ (U+FF20) and ＊ (U+FF0A) are tolerated; the relaxed pass
  // accepts a marker whose @* prefix Google dropped or shortened.
  const at = '@\\uFF20', star = '*\\uFF0A';
  const re = new RegExp(
    (requireAt ? '[' + at + '][' + star + ']' : '[' + at + ']?[' + star + ']?') +
    '\\s*\\[\\s*(\\d+)\\s*\\]', 'g');
  const cuts = [];
  let expected = 1;
  while (expected <= rowsCount) {
    const m = re.exec(text);
    if (!m) return null;
    if (Number(m[1]) !== expected) continue;
    cuts.push({ markerStart: m.index, after: m.index + m[0].length });
    expected++;
  }
  return cuts.map((cut, i) => {
    const end = i + 1 < cuts.length ? cuts[i + 1].markerStart : text.length;
    // Newlines inside a span are Google re-flowing sentences; a TSV cell
    // must stay a single line, so they collapse to a space.
    return text.slice(cut.after, end).replace(/[\r\n\t]+/g, ' ').trim();
  });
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
function splitLargeText(text, maxChars) {
  if (text.length <= maxChars) return null;
  const chunks = [];
  let current = '';
  for (const piece of splitSentences(text)) {
    if (current && current.length + piece.length > maxChars) {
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
    if (chunks[i].length <= maxChars) {
      parts.push({ text: chunks[i], joiner });
      continue;
    }
    // A single sentence longer than the budget: hard-split so every request
    // still fits the input limit.
    for (let j = 0; j < chunks[i].length; j += maxChars) {
      const lastPiece = j + maxChars >= chunks[i].length;
      parts.push({ text: chunks[i].slice(j, j + maxChars), joiner: lastPiece ? joiner : '' });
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

// 마커가 깨진 묶음의 재시도 계획. … 「 」 〜 ― 『 』 계열 문자가 있는 행은
// 구글이 마커를 깨뜨리거나 문장을 재배치하게 만드는 원인인 경우가 많아
// 개별 요청으로 보내고, 나머지 행은 다시 묶어 요청 1회로 번역한다.
// 묶음은 요청 예산(2,200자 / 20행) 안에서 만들어지므로 그 부분 집합도
// 항상 한 요청에 들어간다 — 재묶음에 추가 분할은 필요 없다. 이 분할은
// 마커 손상 위험 기준이므로 대상 언어와 무관하게 문자 유무만으로 나눈다
// (잘림 "검사"의 ko 게이트와 다르다).
function planMarkerFallback(rows) {
  const specialRows = [], cleanRows = [];
  for (const row of rows) {
    (TRUNCATION_GATE_RE.test(row.source) ? specialRows : cleanRows).push(row);
  }
  return { specialRows, cleanRows, remerge: cleanRows.length >= 2 };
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
  if (firstRow >= 0) rows[firstRow][0] = translated;
  for (let i = 1; i < indices.length; i++) {
    const rowIndex = txtLinePartIndices.indexOf(indices[i]);
    if (rowIndex >= 0) rows[rowIndex][0] = '';
  }
}

$('fileInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    fileType = /\.txt$/i.test(file.name) ? 'txt' : 'tsv';
    if (fileType === 'txt') {
      const parsed = parseTXT(text);
      rows = parsed.rows;
      txtParts = parsed.parts;
      txtLinePartIndices = parsed.linePartIndices;
      fileName = file.name.replace(/\.txt$/i, '') + '_translated.txt';
      $('skipFilled').disabled = true;
      $('mergeRows').disabled = true;
      $('mergeRows').checked = false;
      $('paragraphOption').hidden = false;
      $('skipFilledText').textContent = 'TXT 파일은 빈 줄을 유지하고 나머지 줄을 번역합니다.';
      $('saveBtn').textContent = '번역된 TXT 파일 저장';
    } else {
      rows = parseTSV(text);
      txtParts = null;
      txtLinePartIndices = [];
      fileName = file.name.replace(/\.tsv$/i, '') + '_translated.tsv';
      $('skipFilled').disabled = false;
      $('mergeRows').disabled = false;
      $('paragraphOption').hidden = true;
      $('paragraphMode').checked = false;
      $('skipFilledText').textContent = '번역 열이 채워진 행은 건너뛰기';
      $('saveBtn').textContent = '현재 결과를 TSV로 저장';
    }
    workItems = buildWorkItems();
    $('paragraphMode').disabled = false;
    completed = failed = skipped = processed = 0;
    $('fileInfo').textContent = `${file.name} · ${rows.length}${fileType === 'txt' ? '줄' : '행'}`;
    $('current').textContent = '파일 준비 완료';
    render();
    setStatus('파일을 읽었습니다. Google 번역 페이지의 언어 설정을 확인하세요.');
  } catch (e) { setStatus(`파일 읽기 실패: ${e.message}`, true); }
});

$('paragraphMode').addEventListener('change', () => {
  if (fileType !== 'txt' || running || processed > 0) { $('paragraphMode').checked = progressUnit === '문단'; return; }
  workItems = buildWorkItems();
  completed = failed = skipped = processed = 0;
  $('current').textContent = $('paragraphMode').checked ? '문단 단위 번역 모드' : '줄 단위 번역 모드';
  render();
});

async function activeTranslateTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  let tab = tabs[0];
  if (!tab?.url?.startsWith('https://translate.google.com/')) {
    const candidates = await chrome.tabs.query({ url: 'https://translate.google.com/*' });
    tab = candidates.find(t => t.id != null);
  }
  // The side panel may be opened from any website. Create a background
  // Translate tab if one does not exist, rather than failing the batch job.
  const bringToFront = $('focusTab').checked;
  if (!tab?.id) {
    tab = await chrome.tabs.create({ url: 'https://translate.google.com/', active: bringToFront });
    if (!tab?.id) throw new Error('Google 번역 탭을 열지 못했습니다.');
  }
  tabId = tab.id;
  // Background tabs work too: the content script keeps running there and
  // message passing is not affected. Only bring the tab to the front when
  // the user explicitly asked for it.
  if (bringToFront) {
    await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  }
  return tabId;
}

async function sendToPage(message) {
  if (tabId == null) await activeTranslateTab();
  // A newly-created tab can finish navigation just before its content script
  // becomes available. Retry only the initial handshake window.
  let lastError;
  for (let attempt = 0; attempt < 24; attempt++) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (error) {
      lastError = error;
      if (attempt === 23) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError || new Error('Google 번역 페이지와 통신할 수 없습니다.');
}

async function prepareTranslateTab() {
  try {
    const existing = await chrome.tabs.query({ url: 'https://translate.google.com/*' });
    if (existing.some(tab => tab.id != null)) {
      setStatus('Google 번역 탭을 찾았습니다. 페이지의 언어 설정을 확인하세요.');
      return;
    }
    const tab = await chrome.tabs.create({ url: 'https://translate.google.com/', active: $('focusTab').checked });
    tabId = tab.id;
    setStatus($('focusTab').checked
      ? 'Google 번역 페이지를 열었습니다. 언어를 설정한 뒤 번역을 시작하세요.'
      : 'Google 번역 페이지를 백그라운드 탭으로 열었습니다. 탭에서 언어를 설정한 뒤 번역을 시작하세요.');
  } catch (error) {
    setStatus(`Google 번역 페이지를 자동으로 열지 못했습니다: ${error.message}`, true);
  }
}

// Bring the Translate tab forward as soon as the user opts in.
$('focusTab').addEventListener('change', async () => {
  if (!$('focusTab').checked) return;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://translate.google.com/*' });
    const tab = tabs.find(t => t.id != null) || (tabId != null ? await chrome.tabs.get(tabId) : null);
    if (tab?.id) {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch (_) {}
});

async function waitWhilePaused() {
  while (paused && !stopRequested) await new Promise(resolve => setTimeout(resolve, 200));
}

$('startBtn').addEventListener('click', async () => {
  if (running || !rows.length) return;
  try {
    await activeTranslateTab();
    const info = await sendToPage({ type: 'GTTSV_PAGE_INFO' });
    if (!info?.hasInput) throw new Error('Google 번역 입력창을 찾지 못했습니다. translate.google.com의 텍스트 번역 화면을 열어 주세요.');
    $('sourceLang').textContent = info.source;
    $('targetLang').textContent = info.target;
    targetLang = info.target || '';
    if (info.source === '페이지에서 확인 필요' || info.target === '페이지에서 확인 필요') {
      setStatus('언어 코드가 URL에서 확인되지 않습니다. 페이지의 언어 선택을 직접 확인한 뒤 계속 진행하세요.');
    }
  } catch (e) { setStatus(e.message, true); return; }

  running = true; paused = false; stopRequested = false; haltedOnError = false;
  $('startBtn').disabled = true; $('pauseBtn').disabled = false; $('stopBtn').disabled = false;
  const delay = Number($('delay').value);
  workItems = buildWorkItems();
  runItems = fileType === 'tsv' ? buildTsvItems(workItems) : workItems;
  const mergedGroups = fileType === 'tsv' ? runItems.filter(it => it.group).length : 0;
  setStatus(mergedGroups
    ? `번역을 시작했습니다. 행을 묶어 요청 ${runItems.length}개로 진행합니다 (묶음 ${mergedGroups}개).`
    : '번역을 시작했습니다.');
  $('paragraphMode').disabled = true;
  $('mergeRows').disabled = true;
  const failHalting = (count, message) => {
    failed += count;
    haltedOnError = true;
    stopRequested = true;
    setStatus(message, true);
  };
  // 행 단위 개별 재시도(마커 누락 폴백과 잘림 의심 재번역이 공용). 실패 시
  // 안전 중단 처리 후 null을 돌려준다.
  const translateRowSingle = async row => {
    let single;
    try {
      single = await sendToPage({ type: 'GTTSV_TRANSLATE', text: row.source, timeoutMs: 60000 });
    } catch (err) {
      failHalting(1, `${row.rowIndex + 1}행 개별 재시도 오류로 작업을 중단했습니다: ${err.message}`);
      return null;
    }
    if (!single?.ok) {
      if (single?.error === 'CANCELLED') return null;
      failHalting(1, `${row.rowIndex + 1}행 번역을 확인하지 못해 안전을 위해 작업을 중단했습니다: ${single?.error || '알 수 없는 오류'}`);
      return null;
    }
    return single.translation.replace(/[\r\n]+/g, ' ').trim();
  };
  // 잘림 의심 결과를 한 번만 다시 번역해 본다(게이트: 대상 언어 ko + 원문에
  // … 「 」 〜 ― 『 』 계열 문자 — 아니면 아무 일도 하지 않는다). 재번역이
  // 검사를 통과하면 그 결과를, 아니면 원래 결과를 돌려준다. 검사가 행을
  // 실패 처리하거나 작업을 중단시키지는 않는다.
  const refineTruncated = async (source, text, label) => {
    if (!needsTruncationCheck(source) || !looksTruncated(source, text)) return text;
    $('current').textContent = `${label} 번역이 잘렸을 수 있어 한 번 더 시도`;
    try {
      const retry = await sendToPage({ type: 'GTTSV_TRANSLATE', text: source, timeoutMs: 60000 });
      if (retry?.ok) {
        const retryText = retry.translation.replace(/[\r\n]+/g, ' ').trim();
        if (!looksTruncated(source, retryText)) return retryText;
      }
    } catch (_) { /* 잘림 재검사 실패는 원래 결과를 유지 */ }
    return text;
  };
  let displayIndex = 0;
  for (const item of runItems) {
    if (stopRequested) break;
    await waitWhilePaused();
    if (stopRequested) break;
    displayIndex++;
    const itemCount = item.group ? item.rows.length : 1;
    const source = item.group ? item.rows[0].source : item.source;
    if (!source.trim() || (fileType === 'tsv' && !item.group && $('skipFilled').checked && item.target.trim())) {
      skipped += itemCount; processed += itemCount; render(); continue;
    }
    $('current').textContent = item.group
      ? `${processed + 1}~${processed + itemCount}행 묶음 번역 중: ${source.slice(0, 80)}`
      : `${displayIndex}${progressUnit} 번역 중: ${source.slice(0, 100)}`;
    try {
      if (item.group) {
        const joined = buildMergedText(item.rows);
        // Larger batches stream more lines; keep the timeout generous.
        const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: joined, timeoutMs: 120000 });
        if (!response?.ok) {
          if (response?.error === 'CANCELLED') break;
          failHalting(itemCount, `${processed + 1}~${processed + itemCount}행 묶음 번역을 확인하지 못해 안전을 위해 작업을 중단했습니다: ${response?.error || '알 수 없는 오류'}`);
        } else {
          const segments = splitMergedTranslation(response.translation, item.rows.length);
          if (segments) {
            // 잘림 검사를 통과한 행은 그대로 저장하고, 잘림 의심 행만 골라
            // 개별 재번역한다(게이트를 통과한 행에만 검사가 적용된다).
            const suspects = [];
            item.rows.forEach((row, index) => {
              if (needsTruncationCheck(row.source) && looksTruncated(row.source, segments[index])) {
                suspects.push({ row, segment: segments[index] });
              } else {
                rows[row.rowIndex][1] = segments[index];
                completed++;
              }
            });
            if (suspects.length) {
              $('current').textContent = `${processed + 1}~${processed + itemCount}행 묶음 중 잘림 의심 ${suspects.length}행을 개별 재번역`;
              for (const { row, segment } of suspects) {
                if (stopRequested) break;
                const retry = await translateRowSingle(row);
                if (retry === null) break;
                // 재번역도 여전히 잘림 의심이면 원래 결과를 유지한다.
                rows[row.rowIndex][1] = looksTruncated(row.source, retry) ? segment : retry;
                completed++;
              }
            }
          } else {
            // A @*[n] marker is missing or out of order. Retry in two tiers:
            // rows without the risky punctuation are re-merged into one
            // request (a subset of the group always fits the request budget),
            // while the punctuation rows — the usual trigger for marker
            // mangling — go one by one. No row ever receives another row's
            // text: the re-merged batch is marker-scanned exactly like the
            // original one.
            const { specialRows, cleanRows, remerge } = planMarkerFallback(item.rows);
            let cleanDone = false;
            if (remerge) {
              $('current').textContent = `${processed + 1}~${processed + itemCount}행 마커 불일치: 특수 문자 없는 ${cleanRows.length}행은 재묶음 번역, 특수 문자 ${specialRows.length}행은 개별 번역`;
              try {
                const response = await sendToPage({
                  type: 'GTTSV_TRANSLATE', text: buildMergedText(cleanRows), timeoutMs: 120000
                });
                const segs = response?.ok
                  ? splitMergedTranslation(response.translation, cleanRows.length) : null;
                if (segs) {
                  // Clean rows carry no gate chars, so no truncation check
                  // applies to them by construction.
                  cleanRows.forEach((row, index) => { rows[row.rowIndex][1] = segs[index]; });
                  completed += cleanRows.length;
                  cleanDone = true;
                }
              } catch (_) { /* 재묶음 실패는 아래 행 단위 재시도로 이어진다 */ }
            } else {
              $('current').textContent = `${processed + 1}~${processed + itemCount}행 묶음 결과에서 행 마커를 확인하지 못해 개별 번역으로 재시도`;
            }
            const doneRows = new Set(cleanDone ? cleanRows.map(row => row.rowIndex) : []);
            for (const row of item.rows) {
              if (doneRows.has(row.rowIndex)) continue;
              if (stopRequested) break;
              const retry = await translateRowSingle(row);
              if (retry === null) break;
              rows[row.rowIndex][1] = await refineTruncated(row.source, retry, `${row.rowIndex + 1}행`);
              completed++;
            }
          }
        }
      } else {
        // Text beyond Google's input limit used to fail outright; split it
        // at sentence boundaries and pack as many sentences per request as
        // fit, in order.
        const parts = splitLargeText(source, INPUT_SAFE_LIMIT);
        let translated = null;
        if (!parts) {
          const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: source, timeoutMs: 60000 });
          if (!response?.ok) {
            if (response?.error === 'CANCELLED') break;
            failHalting(itemCount, `${displayIndex}${progressUnit} 번역을 확인하지 못해 안전을 위해 작업을 중단했습니다: ${response?.error || '알 수 없는 오류'}`);
          } else {
            translated = response.translation.replace(/[\r\n]+/g, ' ').trim();
          }
        } else {
          $('current').textContent = `${displayIndex}${progressUnit} 문장이 매우 길어 ${parts.length}개 요청으로 나눠 번역 중`;
          const chunkTexts = [];
          let complete = true;
          for (const part of parts) {
            if (stopRequested) { complete = false; break; }
            const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: part.text, timeoutMs: 60000 });
            if (!response?.ok) {
              if (response?.error === 'CANCELLED') { complete = false; break; }
              failHalting(itemCount, `${displayIndex}${progressUnit} 번역을 확인하지 못해 안전을 위해 작업을 중단했습니다: ${response?.error || '알 수 없는 오류'}`);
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
              $('current').textContent = `${displayIndex}${progressUnit} 번역이 잘렸을 수 있어 마지막 구간만 다시 시도`;
              try {
                const last = parts[parts.length - 1];
                const retry = await sendToPage({ type: 'GTTSV_TRANSLATE', text: last.text, timeoutMs: 60000 });
                if (retry?.ok) {
                  const trial = joinChunks(chunkTexts.slice(0, -1)) +
                    retry.translation.replace(/[\r\n\t]+/g, ' ').trim() + (last.joiner || '');
                  if (!looksTruncated(source, trial)) translated = trial;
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
          translated = await refineTruncated(source, translated, `${displayIndex}${progressUnit}`);
        }
        if (translated !== null) {
          if (fileType === 'txt') {
            applyTxtTranslation(item, translated);
          } else {
            rows[item.rowIndex][1] = translated;
          }
          completed++;
        }
      }
    } catch (e) {
      failHalting(itemCount, `${displayIndex}${progressUnit} 오류로 작업을 중단했습니다: ${e.message}`);
    }
    processed += itemCount; render();
    if (displayIndex < runItems.length && !stopRequested) await new Promise(resolve => setTimeout(resolve, delay));
  }
  running = false; paused = false;
  $('startBtn').disabled = false; $('pauseBtn').disabled = true; $('stopBtn').disabled = true;
  $('pauseBtn').textContent = '일시정지';
  $('current').textContent = haltedOnError ? '오류 감지로 안전 중단했습니다.' : (stopRequested ? '사용자가 작업을 중단했습니다.' : '작업 종료');
  if (!haltedOnError) setStatus(stopRequested ? '중단했습니다. 현재까지의 결과를 저장할 수 있습니다.' : '배치 번역 작업이 끝났습니다.');
  render();
});

$('pauseBtn').addEventListener('click', () => {
  if (!running) return;
  paused = !paused;
  $('pauseBtn').textContent = paused ? '재개' : '일시정지';
  setStatus(paused ? '일시정지했습니다.' : '번역을 재개합니다.');
});

$('stopBtn').addEventListener('click', async () => {
  stopRequested = true; paused = false;
  $('pauseBtn').textContent = '일시정지';
  try { await sendToPage({ type: 'GTTSV_CANCEL' }); } catch (_) {}
  setStatus('중단 요청을 보냈습니다. 현재 행을 정리하고 있습니다.');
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
