const $ = id => document.getElementById(id);
let rows = [];
let fileName = 'translated.tsv';
let fileType = 'tsv';
let txtParts = null;
let txtLinePartIndices = [];
let workItems = [];
let progressUnit = '행';
let running = false;
let paused = false;
let stopRequested = false;
let haltedOnError = false;
let completed = 0, failed = 0, skipped = 0, processed = 0;
let tabId = null;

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
      $('paragraphOption').hidden = false;
      $('skipFilledText').textContent = 'TXT 파일은 빈 줄을 유지하고 나머지 줄을 번역합니다.';
      $('saveBtn').textContent = '번역된 TXT 파일 저장';
    } else {
      rows = parseTSV(text);
      txtParts = null;
      txtLinePartIndices = [];
      fileName = file.name.replace(/\.tsv$/i, '') + '_translated.tsv';
      $('skipFilled').disabled = false;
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
    if (info.source === '페이지에서 확인 필요' || info.target === '페이지에서 확인 필요') {
      setStatus('언어 코드가 URL에서 확인되지 않습니다. 페이지의 언어 선택을 직접 확인한 뒤 계속 진행하세요.');
    }
  } catch (e) { setStatus(e.message, true); return; }

  running = true; paused = false; stopRequested = false; haltedOnError = false;
  $('startBtn').disabled = true; $('pauseBtn').disabled = false; $('stopBtn').disabled = false;
  setStatus('번역을 시작했습니다.');
  const delay = Number($('delay').value);
  workItems = buildWorkItems();
  $('paragraphMode').disabled = true;
  for (let i = 0; i < workItems.length; i++) {
    if (stopRequested) break;
    await waitWhilePaused();
    if (stopRequested) break;
    const item = workItems[i];
    const source = item.source;
    if (!source.trim() || (fileType === 'tsv' && $('skipFilled').checked && item.target.trim())) {
      skipped++; processed++; render(); continue;
    }
    $('current').textContent = `${i + 1}${progressUnit} 번역 중: ${source.slice(0, 100)}`;
    try {
      const response = await sendToPage({ type: 'GTTSV_TRANSLATE', text: source, timeoutMs: 60000 });
      if (!response?.ok) {
        if (response?.error === 'CANCELLED') break;
        failed++;
        haltedOnError = true;
        stopRequested = true;
        setStatus(`${i + 1}${progressUnit} 번역을 확인하지 못해 안전을 위해 작업을 중단했습니다: ${response?.error || '알 수 없는 오류'}`, true);
      } else {
        const translated = response.translation.replace(/[\r\n]+/g, ' ').trim();
        if (fileType === 'txt') {
          applyTxtTranslation(item, translated);
        } else {
          rows[item.rowIndex][1] = translated;
        }
        completed++;
      }
    } catch (e) {
      failed++;
      haltedOnError = true;
      stopRequested = true;
      setStatus(`${i + 1}${progressUnit} 오류로 작업을 중단했습니다: ${e.message}`, true);
    }
    processed++; render();
    if (i < workItems.length - 1 && !stopRequested) await new Promise(resolve => setTimeout(resolve, delay));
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
