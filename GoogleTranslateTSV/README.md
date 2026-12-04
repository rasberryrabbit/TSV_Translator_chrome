# Google Translate File Translator (MV3) — 0.2.6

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


## 0.2.3 TSV 짧은 행 묶음 번역
- TSV에서 `짧은 행 묶어서 한 번에 번역` 옵션(기본값: 켬)을 추가했습니다. 연속된 짧은 행을 개행 문자로 연결해 한 번의 Google 번역 요청으로 보내고, 결과를 줄 단위로 분리해 각 행의 번역 열에 배정합니다. 요청 횟수가 크게 줄어 대용량 TSV 처리 속도가 빨라집니다.
- 묶음 규칙: 한 줄 150자 이하, 요청당 최대 10행 / 700자. 150자를 초과하는 행, 빈 행, (건너뛰기 옵션이 켜져 있을 때) 번역 열이 채워진 행은 묶음에서 제외되고 개별로 처리되며, 이런 행은 묶음 경계를 나눕니다.
- 결과 분리는 줄 수가 요청 행 수와 정확히 일치할 때만 인정합니다. Google이 줄을 합치거나 나눠 줄 수가 어긋나면 해당 묶음만 자동으로 행 단위 개별 번역으로 재시도하므로, 다른 행의 번역문이 잘못 저장되는 일이 없습니다.
- 멀티라인 입력 결과 추출을 위해 결과 영역 노드를 화면 세로 위치 기준으로 줄 단위 클러스터링하고, 줄 사이를 개행 문자로 연결해 반환합니다. 줄 안의 노드 연결 방식(공백/붙임)은 기존 규칙을 그대로 사용합니다. TXT 문단 모드도 같은 경로를 사용하며 최종 결과는 기존과 동일하게 줄바꿈이 공백으로 정리됩니다.
- 묶음 요청은 결과가 줄 단위로 스트리밍되는 것을 고려해 안정화 대기를 1.2초 → 1.8초로 늘리고, 타임아웃을 90초로 사용합니다.
- 역슬래시 이스케이프(`\n`, `\t` 등) 보존 로직은 묶음에서도 그대로 동작합니다. 이스케이프가 포함된 행은 구간별로 번역되어 기존과 동일하게 원래 문자가 보존됩니다.
- TXT 파일에서는 이 옵션이 비활성화됩니다(TXT는 문단 단위 번역 옵션이 같은 역할을 함).
- 주의: 묶음 번역은 Google 번역 결과가 "입력 줄 수 = 출력 줄 수"로 유지되는 것에 의존합니다. 어긋나면 자동으로 개별 번역으로 전환되지만, 묶음 내 행 간 문맥은 공유되지 않습니다. 언어쌍/파일 조합에 따라 폴백이 잦으면 옵션을 끄고 기존 방식으로 진행하세요.


## 0.2.4 묶음 결과 행 마커(-[nn]) 분리
- 0.2.3의 묶음 번역은 "출력 줄 수 = 입력 행 수"가 유지될 때만 결과를 인정했지만, 구글이 문장 경계를 기준으로 줄을 다시 나누면 줄 수가 같은데도 내용이 한 행씩 밀리는 문제가 있었습니다(예: 1행의 두 번째 문장이 2행 앞에 붙어 저장됨).
- 묶음 요청의 각 행 앞에 `-[1]`, `-[2]` … 마커를 붙여 보냅니다. 결과에서는 줄 수를 세지 않고 마커를 순서대로 스캔해 마커 사이 구간을 해당 행의 번역문으로 배정합니다. 구글이 줄을 합치거나 문장을 다음 줄로 밀어도 행 배정이 어긋나지 않습니다.
- 실제 구글 번역 엔진(ja→ko)에서 마커 생존을 확인했습니다: 2행/10행 묶음 모두 `-[1]`~`-[10]` 마커가 정확한 순서로 그대로 출력되었고, 문제 보고 예시(1행에 문장 2개)에서도 두 문장이 모두 1행에 유지되었습니다.
- 마커 인식은 변형에 관용적입니다: 마커 뒤 공백, 하이픈이 빠진 `[n]`, 전각 숫자/괄호(［１］)까지 허용합니다. 본문에 `[12]` 같은 숫자가 있어도 기대 번호 순서 스캔으로 오판하지 않습니다.
- 마커가 하나라도 누락되거나 순서가 어긋나면 해당 묶음 전체를 행 단위 개별 번역으로 재시도하므로, 다른 행의 번역문이 잘못 저장되는 일은 여전히 없습니다.
- 묶음 구간 안에서 줄바꿈은 저장 시 공백으로 정리됩니다(TSV 셀은 항상 한 줄 유지).
- 묶음 규칙(150자 이하 / 요청당 최대 10행 700자, 개별 폴백, TXT에서 비활성화)은 0.2.3과 동일합니다.


## 0.2.5 긴 행 묶음 번역 + 초과 길이 문장 분할
- 긴 행이 한 문장씩 개별 요청으로 처리되던 규칙을 없앴습니다. 기존에는 150자를 초과하는 행이 무조건 묶음에서 제외되어(긴 행 = 요청 1회씩) 긴 행이 많은 파일에서 요청 수가 여전히 많았습니다. 0.2.4의 마커 기반 결과 분리는 줄 수에 의존하지 않으므로, 이제 행 길이와 무관하게 연속 행을 묶습니다.
- 요청 하나에 가용한 만큼의 행을 모두 넣도록 예산을 늘렸습니다: 요청당 원문 2,000자 / 최대 20행 (기존 700자 / 10행). 구글 번역 웹 입력 한도(5,000자) 안전권 안이며, `-[n]` 마커가 추가로 붙어도 최대 약 4,400자 수준입니다.
- 요청 예산(2,000자)을 혼자서 채우는 행은 묶음에서 제외되고 개별로 처리됩니다. 2,800자 이하라면 한 요청으로 그대로 전송됩니다.
- 행/문단 전체가 구글 입력 한도를 넘는 매우 큰 문장(2,400자 초과)은 이전 버전에서는 입력 실패로 작업이 중단됐습니다. 이제 문장 종결 부호(。！？… 등, 라틴 문자는 뒤에 공백이 있을 때만)를 기준으로 잘라, 한 요청에 들어가는 문장을 모두 담은 청크로 나눠 순서대로 번역한 뒤 순서대로 이어 붙입니다. 문장 1개씩 요청하는 방식이 아니며, 종결 부호 뒤 원문의 공백 유무에 따라 이어 붙임 구분을 정합니다. 문장 종결 부호가 전혀 없는 경우에만 안전을 위해 문자 단위 절단으로 분할합니다.
- 묶음 요청 타임아웃을 90초 → 120초로 늘려 대형 묶음의 스트리밍 지연에 대응했습니다.
- 마커 누락 시 행 단위 개별 번역 폴백, 백그라운드 탭 동작, TXT 모드 등 나머지 동작은 0.2.4와 동일합니다. 옵션 라벨이 `짧은 행 묶어서 한 번에 번역`에서 `행 묶어서 한 번에 번역`으로 바뀌었습니다.


## 0.2.6 행 마커를 `@*[n]`으로 변경
- 묶음 요청의 행 마커를 `-[n]`에서 `@*[n]`으로 바꿨습니다. 각 행 앞에 `@*[1]`, `@*[2]` … 를 붙여 보내고, 결과에서는 마커를 순서대로 스캔해 마커 사이 구간을 해당 행의 번역문으로 배정합니다.
- 마커 인식은 변형에 관용적입니다: 전각 `＠＊［１］`, 마커 뒤 공백, `@`나 `*`가 빠진 `@[n]` / `*[n]` / `[n]`까지 허용합니다. 본문에 `[12]` 같은 숫자가 있어도 기대 번호 순서 스캔으로 오판하지 않습니다.
- 마커가 하나라도 누락되거나 순서가 어긋나면 해당 묶음 전체를 행 단위 개별 번역으로 재시도하는 기존 폴백은 그대로입니다.
