let cancelled = false;
let cancelCurrentWait = null;

// chrome.i18n: 브라우저 로케일이 ko면 한국어, 그 외 로케일은 default locale(en).
const msg = (key, ...subs) =>
  chrome.i18n.getMessage(key, subs.length ? subs.map(String) : undefined) || key;

const RESULT_SELECTORS = [
  'span[jsname="W297wb"]',
  '[data-language-for-alternatives]',
  '[aria-label*="Translation result" i]'
];

function sourceBox() {
  return document.querySelector('textarea[aria-label="Source text"]') ||
    document.querySelector('textarea[aria-label*="Source text" i]') ||
    document.querySelector('textarea');
}

function visible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
}

function isResultPlaceholder(text) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return new Set([
    '번역',
    'Translation',
    '번역 결과 사용 가능',
    'Translation results available',
    '번역 결과가 표시됩니다',
    'Translation is available',
    '번역 중',
    'Translating'
  ]).has(normalized);
}

function separatorBetweenNodes(left, right) {
  // Preserve whitespace that actually exists between sibling/descendant
  // result nodes. Do not blindly insert a space: Google can split a word
  // across adjacent spans (for example, "Steam" -> "S" + "team").
  try {
    const range = document.createRange();
    range.setStartAfter(left);
    range.setEndBefore(right);
    const between = range.toString();
    if (/\s/.test(between)) return ' ';
  } catch (_) {
    // Nodes can be re-parented during a Google Translate DOM update.
  }

  const leftDisplay = getComputedStyle(left).display;
  const rightDisplay = getComputedStyle(right).display;
  if (leftDisplay === 'block' || rightDisplay === 'block' ||
      leftDisplay === 'list-item' || rightDisplay === 'list-item') return ' ';
  return '';
}

// For multi-line inputs (merged TSV rows, TXT paragraphs) the result area
// renders one visual line per input line. Cluster the matched nodes by their
// vertical position so that each visual line becomes one output line,
// regardless of whether Google wraps lines in block containers or <br>
// elements. Lines are joined with '\n' so the caller can split the result
// back into per-row translations.
function joinResultLines(parts) {
  const lines = [];
  let current = null;
  let currentTop = 0;
  for (const part of parts) {
    const rect = part.node.getBoundingClientRect();
    const threshold = Math.max(6, rect.height * 0.6);
    if (!current || Math.abs(rect.top - currentTop) > threshold) {
      current = [];
      lines.push(current);
      currentTop = rect.top;
    }
    current.push(part);
  }
  const out = [];
  for (const line of lines) {
    let text = line[0].text;
    for (let i = 1; i < line.length; i++) {
      text += separatorBetweenNodes(line[i - 1].node, line[i].node) + line[i].text;
    }
    out.push(text.trim());
  }
  // Drop leading/trailing empty lines only; keep middle empties so the line
  // count stays aligned with the request whenever possible.
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}

function resultNodes(multiline = false) {
  for (const selector of RESULT_SELECTORS) {
    const candidates = [...document.querySelectorAll(selector)].filter(visible);
    if (!candidates.length) continue;

    // Keep only outermost matching nodes, in document order.
    const topLevel = candidates.filter(node =>
      !candidates.some(other => other !== node && other.contains(node))
    );

    const parts = topLevel
      .map(node => ({
        node,
        text: (node.innerText || node.textContent || '').replace(/\u00a0/g, ' ').trim()
      }))
      .filter(part => part.text && !isResultPlaceholder(part.text));

    if (parts.length) {
      let text;
      if (multiline) {
        text = joinResultLines(parts);
      } else {
        text = parts[0].text;
        for (let i = 1; i < parts.length; i++) {
          text += separatorBetweenNodes(parts[i - 1].node, parts[i].node) + parts[i].text;
        }
        text = text.trim();
      }
      if (text && !isResultPlaceholder(text)) {
        return { selector, nodes: topLevel, text };
      }
    }
  }
  return { selector: '', nodes: [], text: '' };
}
function resultText(multiline = false) {
  return resultNodes(multiline).text;
}

function setNativeValue(el, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new InputEvent('input', {
    bubbles: true,
    inputType: value ? 'insertText' : 'deleteContentBackward',
    data: value || null
  }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// Yield through a MessageChannel so that the following setTimeout is created
// outside of any timer callback. Chrome raises a timer's "nesting level" only
// when it is scheduled from inside another timer's callback, and applies its
// heavy hidden-tab throttling (about one run per minute) once that level
// reaches 5. Resetting the level on every poll keeps this loop working when
// the Google Translate tab is a hidden background tab.
function eventLoopTurn() {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(null);
  });
}

async function waitForSourceValue(box, expected, timeoutMs = 4000) {
  const start = Date.now();
  let stableSince = 0;
  while (Date.now() - start < timeoutMs) {
    if (cancelled) throw new Error('CANCELLED');
    if (box.isConnected && box.value === expected) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= 250) return;
    } else {
      stableSince = 0;
    }
    await eventLoopTurn();
    // Hidden tabs batch timers to about one run per second, so background
    // polls land on ~1s ticks; visible tabs keep the original 80ms cadence.
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(expected
    ? msg('errSourceNotSettled')
    : msg('errSourceNotCleared'));
}

function nodeIsWithinResult(node, candidates) {
  if (!node) return false;
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!element) return false;
  return candidates.some(candidate =>
    candidate === element || candidate.contains(element)
  );
}

// 이전 결과 전체가 새 결과 안에 그대로 포함되어 있는지(앞/뒤에 뭔가 덧붙은
// 형태인지) 검사한다. Google은 번역 대기 중 이전 요청의 결과 위에 참고
// 콘텐츠(사전 카드, 발음 표기 등)를 늦게 덧붙일 수 있다. 그러면 결과 텍스트가
// "이전 번역 + 참고 내용"으로 바뀌어 isNewValue 게이트를 통과하므로, 안정
// 검사만으로는 옛 결과를 새 번역으로 확정하는 경합을 막을 수 없다. 공백을
// 정규화해 비교한다(행 재배치로 공백이 달라질 수 있기 때문).
function staleOverlap(previousText, currentText) {
  const norm = s => (s || '').replace(/\s+/g, ' ').trim();
  const prev = norm(previousText);
  const cur = norm(currentText);
  if (!prev || prev.length < 8) return false;
  return cur !== prev && cur.includes(prev);
}

function createOutputWaiter({ timeoutMs, stableMs, previousText, multiline = false, box, submitted = '' }) {
  let arm;
  const promise = new Promise((resolve, reject) => {
    let stableTimer = null;
    let timeoutTimer = null;
    let last = '';
    let settled = false;
    let armed = false;
    let sawReset = false;
    let outputMutationAfterInput = false;
    let mutationCount = 0;
    let lastSelector = '';
    let lastObservedText = '';
    let lastChangeAt = 0;

    const cleanup = () => {
      observer.disconnect();
      clearTimeout(stableTimer);
      clearTimeout(timeoutTimer);
      cancelCurrentWait = null;
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      err ? reject(err) : resolve(value);
    };

    const confirmStable = () => {
      const finalResult = resultNodes(multiline);
      if (finalResult.text && finalResult.text === last &&
          (finalResult.text !== previousText || outputMutationAfterInput)) {
        // 새 렌더가 시작됐다는 증거(제출 텍스트가 입력란에 있는 상태에서 결과
        // 영역이 비워짐)가 관측되지 않았는데, 결과가 "이전 결과 전체 + 덧붙인
        // 무언가" 형태라면 이는 아직 남아 있는 옛 결과에 참고 콘텐츠가 늦게
        // 붙은 것이다 — 새 번역으로 확정하지 않고 GT가 결과를 지우고 다시
        // 그릴 때까지 기다린다. 이전과 동일한 결과(반복 행)는 기존의
        // outputMutationAfterInput 게이트가 그대로 처리한다.
        if (!sawReset && staleOverlap(previousText, finalResult.text)) return false;
        finish(null, finalResult.text);
        return true;
      }
      return false;
    };
    const check = () => {
      if (cancelled) return finish(new Error('CANCELLED'));
      if (!armed) return;
      const result = resultNodes(multiline);
      const current = result.text;
      lastSelector = result.selector;
      lastObservedText = current;

      if (!current) {
        // 결과 영역이 비워짐(또는 플레이스홀더만 남음) — 입력란에 이미 제출
        // 텍스트가 들어 있는 상태에서의 비워짐은 GT가 "이 입력"의 번역을 새로
        // 그리기 시작했다는 증거다. 옛 결과 + 늦게 붙은 참고 콘텐츠를 새
        // 번역으로 확정하는 경합을 이 증거로 차단한다(staleOverlap 참조).
        if (submitted && box && box.value === submitted) sawReset = true;
        last = '';
        lastChangeAt = 0;
        clearTimeout(stableTimer);
        stableTimer = null;
        return;
      }

      // A result identical to the previous row is valid only when the result
      // area itself was mutated after this row's source was submitted.
      const isNewValue = current !== previousText;
      if (!isNewValue && !outputMutationAfterInput) return;

      if (current !== last) {
        last = current;
        lastChangeAt = Date.now();
        clearTimeout(stableTimer);
        // Single-level timer. Hidden background tabs run it at their next
        // timer tick (~1s), which still lands inside the row budget.
        stableTimer = setTimeout(() => {
          if (!confirmStable()) check();
        }, stableMs);
      } else if (Date.now() - lastChangeAt >= stableMs) {
        // Quiet time can also be confirmed from MutationObserver events,
        // which are NOT throttled in hidden tabs. This lets background-tab
        // runs finish even when Chrome delays the stability timer.
        confirmStable();
      }
    };

    const observer = new MutationObserver(records => {
      if (armed) {
        const currentNodes = resultNodes().nodes;
        if (records.some(record =>
          nodeIsWithinResult(record.target, currentNodes) ||
          [...record.addedNodes, ...record.removedNodes].some(node =>
            nodeIsWithinResult(node, currentNodes) ||
            (node.nodeType === Node.ELEMENT_NODE &&
             RESULT_SELECTORS.some(selector => node.matches?.(selector) || node.querySelector?.(selector)))
          )
        )) {
          outputMutationAfterInput = true;
          mutationCount++;
        }
      }
      check();
    });

    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true
    });

    cancelCurrentWait = () => finish(new Error('CANCELLED'));
    timeoutTimer = setTimeout(() => {
      // 로케일에 맞는 안내 텍스트로 상세 정보를 조립한다(값 자체는 로케일과
      // 무관하게 들어간다).
      const details = [
        msg('detailSelector', lastSelector || msg('detailNone')),
        msg('detailResultText', lastObservedText
          ? JSON.stringify(lastObservedText.slice(0, 160)) : msg('detailEmpty')),
        msg('detailChanges', mutationCount),
        msg('detailSameAsPrevious', lastObservedText === previousText
          ? msg('detailYes') : msg('detailNo'))
      ].join(', ');
      finish(new Error(msg('errResultTimeout', details)));
    }, timeoutMs);

    arm = () => {
      armed = true;
      check();
    };
  });
  return { promise, arm: () => arm?.() };
}

async function translatePlain(text, timeoutMs = 60000) {
  const box = sourceBox();
  if (!box) throw new Error(msg('errNoInputBoxReload'));
  cancelled = false;

  // Multi-line inputs (merged TSV rows, TXT paragraphs) are rendered as one
  // visual line per input line; extract and join them with newlines so the
  // caller can split the result back per line.
  const multiline = /\n/.test(text);
  const previousText = resultText(multiline);
  setNativeValue(box, '');
  await waitForSourceValue(box, '');
  if (cancelled) throw new Error('CANCELLED');

  // Start observing before submission so fast translations are not missed.
  // Multi-line results stream in line by line; wait a bit longer for quiet.
  const outputWaiter = createOutputWaiter({ timeoutMs, stableMs: multiline ? 1800 : 1200, previousText, multiline, box, submitted: text });
  outputWaiter.arm();
  setNativeValue(box, text);
  try {
    await waitForSourceValue(box, text);
    if (box.value !== text) throw new Error(msg('errInputMismatch'));
  } catch (error) {
    if (cancelCurrentWait) cancelCurrentWait();
    throw error;
  }

  const value = await outputWaiter.promise;
  // The source value is verified right after submission, but Google's page
  // can rewrite the input box during the multi-second translation wait
  // (observed in real runs: the leading @*[1] token of a merged batch
  // vanishes from the box before the result settles). Report whether the
  // submitted text was still intact when the result arrived, so the panel
  // can tell input-side loss from result-side loss.
  return { value, inputChanged: box.value !== text };
}

function toHex3(num) {
  if (num < 0 || num > 0xfff) {
    throw new RangeError(`Escape sequence index out of 3-hex range: ${num}`);
  }
  return num.toString(16).toUpperCase().padStart(3, '0');
}

// Literal `\n` escapes are converted to real linebreaks ('\n') for translation
// and restored back to literal '\\n' afterward; other backslash escapes still
// use opaque placeholders so surrounding sentence context stays intact.
// 요청 텍스트에 실제 개행이 이미 있으면(묶음 배치의 행 구분자) `\n` 이스케이프도
// 불투명 토큰으로 보호한다 — 복구 시 모든 실제 개행을 '\n'으로 되돌리는 규칙이
// 행 구분 개행까지 바꿔 각 행 끝에 '\n'이 하나씩 더 붙는 0.5.9 버그를 막기 위함.
// 단일 행 요청(실제 개행 없음)은 기존대로 실제 개행으로 번역해 줄 단위 문맥을
// 살린다. restoreBackslashEscapes의 개행 변환은 newline 항목이 있을 때만
// 동작하므로, 묶음 배치에서는 변환이 아예 일어나지 않는다.
function protectBackslashEscapes(text) {
  const newlineAsToken = text.includes('\n');
  const matches = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      const offset = i;
      const hasNext = i + 1 < text.length;
      const raw = hasNext ? text.slice(i, i + 2) : '\\';
      matches.push({
        raw,
        offset,
        kind: raw === '\\n' && !newlineAsToken ? 'newline' : 'token'
      });
      if (hasNext) i++;
    }
  }
  if (!matches.length) return { text, tokens: [] };

  let prefix = '{ESC';
  const suffix = '}';
  let nonce = 0;
  while (text.includes(prefix + nonce.toString(36).toUpperCase() + '_')) nonce++;
  prefix += nonce.toString(36).toUpperCase() + '_';

  let output = '';
  let tokenIndex = 0;
  const tokens = [];

  for (const item of matches) {
    if (item.kind === 'newline') {
      output += '\n';
      tokens.push({
        token: null,
        raw: item.raw,
        offset: item.offset,
        kind: 'newline'
      });
    } else {
      const token = `${prefix}${toHex3(++tokenIndex)}${suffix}`;
      output += token;
      tokens.push({
        token,
        raw: item.raw,
        offset: item.offset,
        kind: 'token'
      });
    }
  }

  // Reconstruct full text with protected escapes so non-escape segments stay untouched.
  let rebuilt = '';
  let matchIdx = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      const item = tokens[matchIdx++];
      rebuilt += item.kind === 'newline' ? '\n' : item.token;
      if (i + 1 < text.length) i++;
    } else {
      rebuilt += text[i];
    }
  }

  return { text: rebuilt, tokens };
}

// Restore placeholder tokens and convert actual linebreaks back into literal '\n'
// for escapes that originated as '\\n'. Linebreak counts are intentionally not
// checked because Google Translate frequently adds or removes blank lines.
function restoreBackslashEscapes(translated, tokens) {
  if (!tokens.length) return { value: translated, invalidOffsets: [] };

  const invalidOffsets = [];
  const tokenEntries = tokens.filter(t => t.kind === 'token');
  const newlineEntries = tokens.filter(t => t.kind === 'newline');

  const found = [];
  for (const item of tokenEntries) {
    const first = translated.indexOf(item.token);
    const duplicate =
      first >= 0 && translated.indexOf(item.token, first + item.token.length) >= 0;
    if (first < 0 || duplicate) {
      invalidOffsets.push(item.offset);
      found.push({ item, index: -1, invalid: true });
    } else {
      found.push({ item, index: first, invalid: false });
    }
  }

  const present = found.filter(entry => !entry.invalid);
  for (let i = 1; i < present.length; i++) {
    if (present[i].index <= present[i - 1].index) {
      return {
        value: translated,
        invalidOffsets: tokens.map(item => item.offset)
      };
    }
  }

  let output = translated;
  for (const entry of present.slice().sort((a, b) => b.index - a.index)) {
    output =
      output.slice(0, entry.index) +
      entry.item.raw +
      output.slice(entry.index + entry.item.token.length);
  }

  if (newlineEntries.length > 0) {
    output = output.replace(/\r\n/g, '\n').replace(/\n/g, '\\n');
  }

  return { value: output, invalidOffsets };
}

async function translateOne(text, timeoutMs = 60000) {
  if (cancelled) throw new Error('CANCELLED');
  const protectedText = protectBackslashEscapes(text);
  const result = await translatePlain(protectedText.text, timeoutMs);
  const restored = restoreBackslashEscapes(result.value, protectedText.tokens);
  // 번역 결과의 첫번째 글자에 '>' 문자가 잘못 들어오는 것을 막음.
  const value =
    restored.value.startsWith('>') && !text.startsWith('>')
      ? restored.value.slice(1)
      : restored.value;
  return {
    value,
    invalidEscapeOffsets: restored.invalidOffsets,
    inputChanged: !!result.inputChanged
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'GTTSV_CANCEL') {
    cancelled = true;
    if (cancelCurrentWait) cancelCurrentWait();
    sendResponse({ ok: true });
    return;
  }
  if (message?.type === 'GTTSV_TRANSLATE') {
    // 감시자 시간 초과가 남긴 cancelled 플래그는 그 요청 하나만 죽이고 끝나야
    // 한다. 새 번역 요청에서 플래그를 지우지 않으면 이후 모든 요청이 입구에서
    // CANCELLED로 반환되고, 패널은 이를 사용자 취소로 해석해 조용히 실행을
    // 끝내 버린다 — 큰 파일에서 시간 초과 하나가 뒤의 전부를 번역하지 못하게
    // 남기고 상태에는 "작업 종료"만 남는 원인(0.5.11). 사용자 중단은 패널 쪽
    // stopRequested가 루프를 끊으므로 새 요청에서의 리셋이 중단을 무시하지
    // 않는다.
    cancelled = false;
    translateOne(message.text, message.timeoutMs).then(
      result => sendResponse({ ok: true, translation: result.value, invalidEscapeOffsets: result.invalidEscapeOffsets || [], inputChanged: !!result.inputChanged }),
      error => sendResponse({ ok: false, error: error.message || String(error) })
    );
    return true;
  }
  if (message?.type === 'GTTSV_PAGE_INFO') {
    const params = new URL(location.href).searchParams;
    // 누락된 언어 코드는 null로 보낸다. 로케일별 문구는 패널 쪽에서 붙인다
    // (content ↔ panel 사이에 로케일 문자열 결합이 생기지 않도록).
    sendResponse({
      ok: true,
      source: params.get('sl') || null,
      target: params.get('tl') || null,
      hasInput: !!sourceBox()
    });
  }
});
