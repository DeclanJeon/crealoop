import type { I18nKey } from './en.js';

/** Korean message dictionary matching every key in English dictionary. */
export const ko: Record<I18nKey, string> = {
  // CLI Menus
  'cli.title': 'crealoop — 닫힌 루프 콘텐츠 학습 CLI',
  'cli.banner.health': '상태: {status} | 대기 큐: {pending} | 예측 적중률: {hitRate}',
  'cli.menu.prompt': '작업을 선택하세요',
  'cli.menu.draft': '1) Draft — 기억 프리로드, 수요/예측 고정 및 QA 게이트 검사',
  'cli.menu.collect': '2) Collect — 지표 수집, 초안 바인딩 및 결과 채점',
  'cli.menu.review': '3) Review — 스냅샷 롤백 보호 하에 미달/아웃라이어 회고',
  'cli.menu.memory': '4) Memory — 세컨드브레인 미러링 및 E2+/locked 교훈 승격',
  'cli.menu.doctor': '5) Doctor — 자격증명, CDP, LLM 및 스케줄러 상태 진단',
  'cli.menu.auth_provider_schedule': '6) Auth / Provider / Schedule — 계정 인증, 어댑터 및 자동화 관리',
  'cli.menu.demo': '7) Demo — 인증 없이 10초 만에 전체 학습 루프 체험',
  'cli.menu.exit': '종료',
  'cli.cancelled': '작업이 취소되었습니다.',
  'cli.unknown_command': '알 수 없는 명령어입니다: {command}',

  // Init
  'init.title': 'crealoop 워크스페이스 초기화',
  'init.complete': '{path}에 워크스페이스를 초기화했습니다.',
  'init.gitignore_updated': '.gitignore에 시크릿 및 브라우저 프로필 경로를 추가했습니다: {entries}',
  'init.imported_state': '{path}에서 기존 상태 디렉터리를 가져왔습니다.',

  // Draft & QA
  'draft.title': 'Stage 0: 발행 전 수요 가설 및 QA 게이트',
  'draft.preloaded': 'Stage 0 메모리 프리로드 ({lane}): 규칙={rules}, 잠긴 안티패턴={lockedAnti}, 최근 예측={predictions}, 교훈={lessons}.',
  'draft.passed': '초안 {id}이(가) 레인 {lane}에 등록되었습니다.',
  'draft.blocked': 'QA 게이트({gate})에 의해 차단되었습니다: {reasons}',
  'draft.warn': 'QA 경고 ({gate}): {reasons}',
  'draft.semantic_warn': '의미 기반 QA 경고 ({gate}): {reasons}',

  // Collect
  'collect.title': 'Stage 1: 지표 수집 및 초안 바인딩',
  'collect.paused': '일시정지 파일이 감지되어 수집을 건너뜁니다.',
  'collect.summary': '신규 스냅샷 {appended}건 적재, 만료 {expired}건, 회고 큐 {enqueued}건 등록.',
  'collect.auth_expired': '{platform} 인증이 만료되었습니다. "crealoop auth repair"를 실행하세요.',

  // Review
  'review.title': 'Stage 2: 이벤트 기반 원인 진단 및 메모리 반영',
  'review.empty': '대기 중인 회고 항목이 없어 LLM 호출을 건너뜁니다.',
  'review.done': '회고 항목 {processed}건을 정상 처리했습니다.',
  'review.rolled_back': '회고 검증에 실패하여 이전 상태 스냅샷으로 롤백했습니다.',
  'review.exported_prompt': '마스킹된 회고 프롬프트를 {path}에 저장했습니다.',
  'review.decision_warning': 'Jev 교차 검증 경고: {warning}',
  'review.decision_downgraded': 'Jev 교차 검증에서 근거 부족 규칙 {count}건을 E1으로 하향 조정했습니다: {rules}',

  // Memory
  'memory.title': 'Stage 3: 세컨드브레인 마크다운 미러링',
  'memory.synced': '파일 {files}개 동기화 및 검증/잠금 교훈 {lessons}건 승격 완료.',

  // Doctor
  'doctor.title': 'crealoop Doctor 상태 진단',
  'doctor.ok': '{count}개 점검을 모두 통과했습니다.',
  'doctor.issues': '{passed}개 통과, {failed}개 항목에 조치가 필요합니다.',
  'doctor.decision_ready': '판별 모델 준비 완료 (mode={mode}, model={model}, available={available}).',
  'doctor.decision_disabled': '판별 모델 비활성화됨 (mode=none, model=none, available=false).',
  'doctor.decision_unavailable': '판별 모델을 사용할 수 없습니다 (mode={mode}, model={model}, available={available}).',

  // Auth / Provider / Schedule
  'auth.title': 'BYOC 계정 인증',
  'auth.browser_waiting': '열린 브라우저 창에서 로그인을 완료해 주세요...',
  'auth.ok': '{platform} 인증이 확인되었습니다.',
  'auth.repair_none': '만료된 플랫폼이 없습니다.',
  'auth.repair_done': '다음 플랫폼의 인증을 복구했습니다: {platforms}',
  'provider.listed': '등록된 프로바이더: {count}개',
  'schedule.installed': '{driver} 스케줄러를 등록했습니다.',

  // Demo
  'demo.title': 'crealoop 샌드박스 데모',
  'demo.complete': '{ms}ms 만에 데모를 완료했습니다. 대시보드 경로: {path}',

  // Markdown Mirror Headings
  'dashboard.title': '콘텐츠 학습 대시보드',
  'dashboard.health': '시스템 상태',
  'dashboard.queue': '대기 중인 회고 큐',
  'dashboard.calibration': '예측 캘리브레이션',
  'dashboard.notes': '메모',
  'playbook.title': '레인 플레이북',
  'playbook.verified_rules': '검증된 규칙',
  'playbook.candidate_rules': '후보 규칙',
  'playbook.anti_patterns': '안티패턴',
  'weekly.title': '주간 학습 요약',
};
