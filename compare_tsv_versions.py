# 이전 버전(0.3.7) vs 신규(0.3.8) 번역 결과 비교 검증
# 사용법: python3 -I compare_tsv_versions.py <old.tsv> <new.tsv>
import csv, sys, collections

def load(path):
    with open(path, encoding='utf-8-sig', newline='') as f:
        rows = list(csv.reader(f, delimiter='\t'))
    return rows

def blank(s):
    return not (s or '').strip()

OPENERS, CLOSERS = '「『“', '」』”'
def qbalance(text):
    b = 0
    for ch in (text or ''):
        if ch in OPENERS: b += 1
        elif ch in CLOSERS: b -= 1
    return b

old_rows, new_rows = load(sys.argv[1]), load(sys.argv[2])
print(f'행 수: 이전={len(old_rows)}, 신규={len(new_rows)} (헤더 포함)')
print(f'이전 헤더: {old_rows[0]}')
print(f'신규 헤더: {new_rows[0]}')
ncols_old = collections.Counter(len(r) for r in old_rows)
ncols_new = collections.Counter(len(r) for r in new_rows)
print(f'열 수 분포: 이전={dict(ncols_old)}, 신규={dict(ncols_new)}')

assert len(old_rows) == len(new_rows), '행 수 불일치 — 비교 불가'
hdr = old_rows[0]
ncol = min(min(len(r) for r in old_rows), min(len(r) for r in new_rows))

# 원문 열 판정: 두 파일에서 모든 행이 동일한 열 = 원문
same_cols = [c for c in range(ncol) if all(o[c] == n[c] for o, n in zip(old_rows[1:], new_rows[1:]))]
diff_cols = [c for c in range(ncol) if c not in same_cols]
print(f'\n두 파일에서 동일한 열(원문/불변): {[hdr[c] for c in same_cols]}')
print(f'두 파일에서 다른 열(번역 결과): {[hdr[c] if c < len(hdr) else c for c in diff_cols]}')

src_col = same_cols[0] if same_cols else 0
trans_cols = diff_cols or [ncol - 1]
print(f'→ 원문 열: {src_col} ({hdr[src_col]}), 번역 열: {trans_cols} 로 비교\n')

stats = collections.Counter()
issues = []
samples = collections.defaultdict(list)
all_pairs = list(zip(old_rows, new_rows))
for i, (o, n) in enumerate(all_pairs, start=1):
    src = o[src_col]
    for tc in trans_cols:
        oldt, newt = (o[tc] if tc < len(o) else ''), (n[tc] if tc < len(n) else '')
        if oldt == newt:
            stats['동일'] += 1
            continue
        if blank(oldt) and not blank(newt):
            stats['복구(이전빈→신규채움)'] += 1
            samples['복구'].append((i, src, oldt, newt))
        elif blank(newt) and not blank(oldt):
            stats['퇴보(신규빈)'] += 1
            samples['퇴보'].append((i, src, oldt, newt))
        elif blank(oldt) and blank(newt):
            stats['둘다빈'] += 1
            samples['둘다빈'].append((i, src, oldt, newt))
        else:
            stats['내용다름'] += 1
            samples['내용다름'].append((i, src, oldt, newt))
        # 마커/원문 에코·언어 이상 징후 검사(신규 결과)
        import re
        if re.search(r'(?:[@＠][*＊]?|[*＊])\s*\[\s*\d+\s*\]', newt):
            issues.append(f'{i}행: 신규 번역에 마커형 텍스트 잔존: {newt[:60]!r}')
        if newt and src and newt == src and len(src) > 6:
            stats['원문에코'] += 1
        qb_s, qb_o, qb_n = qbalance(src), qbalance(oldt), qbalance(newt)
        if qb_n > qb_s:
            issues.append(f'{i}행: 신규 괄호 불균형(잘림 의심) src={qb_s} old={qb_o} new={qb_n}: {newt[:50]!r}')

print('=== 열별 비교 요약 ===')
for k, v in stats.items(): print(f'{k}: {v}')
print(f'\n=== 징후 목록 ({len(issues)}건) ===')
for x in issues[:30]: print(' -', x)

print('\n=== 샘플 (각 최대 8건) ===')
for kind in ['복구', '퇴보', '둘다빈', '내용다름']:
    lst = samples[kind]
    print(f'--- {kind}: {len(lst)}건 ---')
    for i, src, oldt, newt in lst[:8]:
        print(f'[{i}] 원문({len(src)}자): {src[:70]}')
        print(f'    이전({len(oldt)}자): {oldt[:70]}')
        print(f'    신규({len(newt)}자): {newt[:70]}')

# 길이 비율 이상(신규): 원문 대비 번역이 비정상적으로 짧거나 김
print('\n=== 길이 비율 이상(신규, 원문≥10자 & 비율<0.15) ===')
flagged = 0
for i, (o, n) in enumerate(all_pairs, start=1):
    src, newt = o[src_col], (n[trans_cols[0]] if trans_cols[0] < len(n) else '')
    if len(src) >= 10 and newt and len(newt) / len(src) < 0.15:
        flagged += 1
        if flagged <= 6:
            print(f'[{i}] {src[:50]} → {newt[:40]} (비율 {len(newt)/len(src):.2f})')
print(f'총 {flagged}건')

# --- 보강 검증 ---
print('\n=== 보강 1: 역방향 길이 이상(번역이 원문의 4배 초과 — 두 행이 한 세그먼트에 뭉친 징후) ===')
cnt = 0
for i, (o, n) in enumerate(all_pairs, start=1):
    src, newt = o[src_col], (n[trans_cols[0]] if trans_cols[0] < len(n) else '')
    if src and newt and len(newt) > 4 * len(src) and len(src) >= 20:
        cnt += 1
        if cnt <= 5: print(f'[{i}] 원문{len(src)}자 → 번역{len(newt)}자: {newt[:60]}')
print(f'총 {cnt}건')

print('\n=== 보강 2: 인접 행 번역 중복(디싱크 징후 — 원문이 다른데 번역이 완전 동일) ===')
cnt = 0
for i in range(1, len(all_pairs)):
    (o1, n1), (o2, n2) = all_pairs[i - 1], all_pairs[i]
    t1 = n1[trans_cols[0]] if trans_cols[0] < len(n1) else ''
    t2 = n2[trans_cols[0]] if trans_cols[0] < len(n2) else ''
    if t1 and t2 and t1 == t2 and o1[src_col] != o2[src_col] and len(t1) >= 15:
        cnt += 1
        if cnt <= 5: print(f'[{i-1}|{i}] 중복: {t1[:60]}')
print(f'총 {cnt}건')

import re
print('\n=== 보강 3: 일본어(가나) 잔존 행(원문≥10자, 가나 3자 이상) ===')
for tag, pairs in [('이전', old_rows), ('신규', new_rows)]:
    c = 0
    for r in pairs:
        t = r[trans_cols[0]] if trans_cols[0] < len(r) else ''
        s = r[src_col]
        if len(s) >= 10 and len(re.findall(r'[ぁ-ゖァ-ヺー]', t)) >= 3: c += 1
    print(f'{tag}: {c}건')

print('\n=== 보강 4: 빈 원문 행(묶음 제외 대상) ===')
print(f'이전: {sum(1 for r in old_rows if not r[src_col].strip())}건, 신규: {sum(1 for r in new_rows if not r[src_col].strip())}건')

# --- 요청 수 추정: 이 배치의 행 길이 분포로 구·신 예산 비교 ---
print('\n=== 보강 5: 묶음 요청 수 추정(이 배치 행 길이 기준, 실패/폴백 제외 하한-상한 근사) ===')
lens = [len(r[src_col]) for r in old_rows if r[src_col].strip()]
total = sum(lens)
print(f'유효 행 {len(lens)}개, 총 {total}자, 평균 {total/len(lens):.0f}자, 최대 {max(lens)}자')
def est(max_chars, max_rows):
    reqs, cur_c, cur_r = 0, 0, 0
    for L in lens:
        if cur_c and (cur_c + L > max_chars or cur_r >= max_rows):
            reqs += 1; cur_c, cur_r = 0, 0
        cur_c += L; cur_r += 1
        if cur_c >= max_chars or cur_r >= max_rows:
            reqs += 1; cur_c, cur_r = 0, 0
    if cur_r: reqs += 1
    return reqs
old_est, new_est = est(2200, 40), est(3200, 60)
print(f'0.3.7 예산(2,200자/40행): ~{old_est}회 | 0.3.8 예산(3,200자/60행): ~{new_est}회 | 절감 {old_est-new_est}회 ({(old_est-new_est)/old_est*100:.0f}%)')
