# Google Translate File Translator (MV3) — 0.2.2

Chrome extension that uses the currently selected language pair on `https://translate.google.com/` and translates TSV rows or plain-text lines/paragraphs sequentially.

## Supported formats

### TSV format
- Column 1: source text
- Column 2: translation (normally empty)
- Rows with an existing translation are skipped by default.
- Blank source rows are preserved and skipped.

### Plain TXT format
- By default, each non-empty line is translated independently.
- The TXT-only **문단 단위로 번역** checkbox groups consecutive non-empty lines into one paragraph; a blank (or whitespace-only) line separates paragraphs.
- In paragraph mode, the paragraph is sent to Google Translate as one request. Its translated text replaces the complete original paragraph; internal line breaks within that paragraph are collapsed, while blank-line paragraph separators and the original line-ending style are retained.
- In line mode, each translated line replaces its corresponding original line.
- The original file is not overwritten in place; the extension downloads a separate file named `<original>_translated.txt`.
- TXT is read as UTF-8.

## Install (unpacked)
1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this folder.
4. Open `https://translate.google.com/` and choose the source and target languages.
5. Click the extension icon to open the side panel, select a TSV file, and start.

## Important limitations of this prototype
- Google Translate does not provide a supported public DOM automation API for this workflow. The extension interacts with the visible page, so changes to Google's page structure can require selector updates.
- The result selector is best-effort and must be tested against the current Google Translate UI and language pair. A result timeout is reported as a failed row; the original row remains intact.
- Google may throttle or temporarily block rapid automated input. Increase the delay if needed.
- Language codes are read from the page URL when available. The extension does not change the selected language pair.
- Do not run multiple batch jobs simultaneously in the same Google Translate tab.

## Development
Files:
- `manifest.json`: MV3 permissions and side panel
- `service-worker.js`: opens the side panel from the extension action
- `sidepanel.html/js/css`: TSV/TXT parsing, batch queue, progress, pause/stop, export
- `content.js`: interaction with Google Translate page


## 0.1.1 변경 사항

- 다음 행을 입력하기 전에 원문 입력란을 비우고 이전 번역 결과가 사라지는지 확인합니다.
- 이전 결과가 지워지지 않으면 해당 행을 실패 처리하여 오래된 번역문을 저장하지 않습니다.
- Google 번역 결과 DOM 변경을 MutationObserver로 감지하여 고정 간격 폴링을 제거했습니다.
- 새 결과가 나타난 뒤 650ms 동안 안정적으로 유지되는지 확인합니다.
- 중단 요청 시 결과 대기를 즉시 해제합니다.


## 0.1.5 변경 사항
- Google 번역 결과 영역의 한국어 안내 문구 `번역`을 실제 번역 결과가 아닌 placeholder로 처리합니다.
- 원문 입력란을 비운 뒤 결과 영역에 안내 문구만 남아 있어도 초기화가 완료된 것으로 판단합니다.


### 0.1.5
- 원문 입력란이 비워졌는지만 초기화 조건으로 확인합니다.
- 번역 결과 영역이 빈 문자열이 되기를 기다리지 않습니다.
- 각 행 시작 시 이전 결과를 기준값으로 저장하고, 그 결과와 다른 새 결과가 안정화된 경우에만 저장합니다.


## 0.1.6 진단 및 결과 감지 개선
- 결과 감시자를 새 원문 입력 전에 설치해 빠른 번역의 감지 누락을 줄입니다.
- 이전 행과 동일한 번역문도 결과 영역 자체의 DOM 갱신이 확인되면 인정합니다.
- 시간 초과 시 결과 선택자, 마지막 결과 텍스트, 결과 영역 변경 횟수를 오류에 포함합니다.

\n## 0.1.7 결과 텍스트 필터 수정
- `[aria-live="polite"]`를 번역문 후보 선택자에서 제거했습니다. 이 영역에는 번역문이 아니라 접근성 알림인 `번역 결과 사용 가능`이 들어갈 수 있습니다.
- `번역 결과 사용 가능` 및 이에 대응하는 영문 안내/상태 문구를 번역문으로 저장하지 않도록 제외했습니다.
- 실제 번역 결과 후보는 기존의 번역 결과 전용 DOM 선택자에서만 찾습니다.

\n## 0.1.8 결과 문장 누락 및 안내 문구 수정
- 결과 선택자에서 일반 `[aria-live="polite"]` 영역을 제외해 접근성 상태 알림을 번역문으로 저장하지 않습니다.
- `번역 결과 사용 가능` 및 대응 영문 상태 문구를 결과에서 제외합니다.
- 동일 선택자에 여러 문장/세그먼트 노드가 있을 때 가장 긴 하나만 선택하던 방식을 제거하고, 중첩 노드를 정리한 뒤 DOM 순서대로 모든 문장을 결합합니다.
- manifest.json의 끝에 잘못 들어간 리터럴 `\\n`을 제거했습니다.


## 0.1.9 문자 보존 및 결과 조합 수정
- 결과 텍스트 정리 정규식의 이중 이스케이프 오류를 수정했습니다. 일반 문자 `t`와 역슬래시가 공백 처리 과정에서 손상되지 않습니다.
- 결과 DOM 조각 사이에 무조건 공백을 넣지 않고, 실제 DOM 사이의 공백 또는 블록 경계를 기준으로 연결합니다. 단어 중간에 임의의 공백이 들어가는 문제를 줄입니다.
- 원문에 포함된 문자 그대로의 역슬래시 이스케이프(`\n`, `\r`, `\t`, `\\` 등)는 번역 구간과 분리해 원래 문자열 그대로 보존합니다. 이스케이프 구간이 있는 행은 일반 텍스트 구간별로 번역하므로 평소보다 번역 요청 횟수가 늘어날 수 있습니다.
- 실제 Google 번역 페이지에서의 동작은 설치 후 테스트가 필요합니다.


## 0.2.0 TXT 파일 지원
- 일반 TXT 파일을 입력으로 지원합니다.
- 비어 있지 않은 각 줄을 독립적으로 번역하고, 저장할 때 번역문으로 해당 원문 줄을 교체합니다.
- 빈 줄과 원본 줄바꿈(CRLF/LF/CR)을 보존합니다.
- 원본 파일을 직접 덮어쓰지는 않으며 `<원본파일명>_translated.txt`로 별도 저장합니다.
- TXT에서는 TSV의 번역 열 건너뛰기 옵션을 비활성화합니다.


## 0.2.1 TXT 문단 단위 번역
- TXT 파일을 선택하면 `문단 단위로 번역 (빈 줄 기준)` 체크박스가 표시됩니다.
- 체크하지 않으면 기존과 같이 비어 있지 않은 각 줄을 독립적으로 번역합니다.
- 체크하면 빈 줄을 기준으로 문단을 묶어 문단 전체를 한 번에 번역합니다.
- 문단 내부의 원래 줄바꿈은 번역 요청에 포함되며, 결과는 하나의 문단 텍스트로 저장됩니다. 문단 사이의 빈 줄과 원본 줄바꿈 형식은 유지합니다.
- TSV를 선택하면 문단 옵션은 숨겨지고 기존 TSV 동작을 유지합니다.


## 0.2.2 백그라운드 탭 동작 수정
- 시작 버튼을 누를 때마다 Google 번역 탭을 강제로 활성화하고 창 포커스를 가져오던 동작을 옵션으로 바꿨습니다. `번역 탭을 화면 앞으로 가져오기`를 끄면(기본값) 다른 탭을 보고 있는 상태에서도 번역이 계속 진행되고, 체크하면 기존처럼 번역 탭이 앞으로 나옵니다.
- 원문 입력 확인 루프가 Chrome의 백그라운드 탭 타이머 스로틀링(숨겨진 탭에서 타이머 최소 1초 지연, 장시간 숨겨진 탭의 분당 1회 수준 스로틀링)에 걸려 `원문이 안정적으로 반영되지 않았습니다` / `번역 결과 대기 시간 초과` 오류로 중단되던 문제를 수정했습니다. 각 폴링 전에 MessageChannel로 이벤트 루프에 복귀시켜 타이머 중첩 수준(nesting level)이 5에 도달하지 않도록 했습니다.
- 결과 안정화(1.2초 무변경) 확인도 MutationObserver 이벤트 기준으로 마지막 변경 경과 시간을 판정합니다. MutationObserver는 숨겨진 탭에서도 스로틀링되지 않으므로, 타이머가 지연되는 백그라운드 탭에서도 결과를 정상 인정합니다.
- 패널을 열 때 번역 페이지가 없으면 백그라운드 탭으로 열도록 바꾸고, `번역 탭을 화면 앞으로 가져오기`를 체크하는 순간 즉시 앞으로 가져옵니다.
- 사용하지 않던 `activeTab`, `scripting`, `storage` 권한을 manifest에서 제거했습니다.
- 주의: 백그라운드 탭은 숨겨진 탭의 타이머 최소 지연 때문에 행당 처리 시간이 눈에 띄게 느려질 수 있습니다. 속도가 중요하면 옵션을 체크해 번역 탭을 앞에 두고 실행하세요.
