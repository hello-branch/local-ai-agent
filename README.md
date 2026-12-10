# 로컬 AI Agent (폐쇄망용) – Phase 4

인터넷이 차단된 환경에서 로컬 LLM(llama.cpp)으로 동작하는 Tool 사용 AI Agent입니다.
설계는 `docs/DESIGN.md`(v0.4)를 따르며, 현재 **Phase 1(코어 MVP) + Phase 2(문서 RAG·OCR·승인·IDE 연동) + Phase 3(모델 관리·다중 사용자·정책·감사) + Phase 4(고도화: 평가·컨텍스트 요약·OCR 보정·자동완성·플러그인·대시보드·오프라인 업데이트)** 와 **후속 보안·운영 보강**(git 실행 강화, 업데이트 서명, 업로드·압축 폭탄 방어, 운영 경고, 로그 보존 등)까지 구현되어 있습니다.

## 구현 범위

### Phase 1 – 코어

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| llama-server 관리 | 하드웨어 감지, CPU/CUDA 선택, GPU 레이어 자동 계산, RAM 가드, 메모리 부족 시 레이어 줄여 재시도 | `src/server/services/runtime-service.ts`, `src/server/runtime/*` |
| 모델 정책 | 중국 모델·파생 모델·비허용 라이선스 차단 | `src/server/policy/model-policy-checker.ts` |
| Agent 루프 | Tool 호출 반복, 네이티브 / JSON Schema 두 방식 지원, 자가 교정, 반복 감지 | `src/server/services/agent-service.ts`, `src/server/agent/*` |
| 실행 상한 | 반복 횟수, 토큰(응답당·생성·누적), 실행 시간, Tool 호출 수, 상한 도달 시 요약(gracefulStop) | `src/server/agent/run-guard.ts` |
| 데이터·파일 Tool | 현재 시간, 계산기, 파일 목록·읽기, 코드 검색, 데이터 구조 확인·SQL 질의(DuckDB) | `src/server/tools/*` |
| IDE 게이트웨이 | OpenAI 호환 `/v1/models`, `/v1/chat/completions` (패스스루 + Tool 호출 변환) | `src/server/services/gateway-service.ts` |

### Phase 2 – 문서·승인·IDE

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 문서 수집 | TXT/MD/코드(UTF-8·CP949), PDF, DOCX, XLSX, PPTX, **HWPX**, 이미지 → 페이지 → 청크 → 색인 (백그라운드 대기열) | `src/server/services/document-service.ts`, `src/server/documents/*` |
| OCR | 스캔 페이지 자동 판별 → 300DPI 렌더링 → 전처리 → Tesseract → 신뢰도 낮으면 "검토 필요" + 검토 화면 | `src/server/services/ocr-service.ts`, `src/components/documents/ocr-review.tsx` |
| 하이브리드 검색 | 단어(조사 대응 접두어) + 3글자 + 의미(임베딩) 검색을 RRF로 병합 | `src/server/services/search-service.ts` |
| 인용 | 실행 안에서 고유한 [n] 번호, 답변의 없는 번호 경고, 출처 목록 표시 | `src/server/agent/citation-registry.ts` |
| 임베딩 서버 | 임베딩용 llama-server를 필요할 때 자동 실행 (CPU 전용) | `src/server/services/embedding-service.ts` |
| 승인 | 파일 수정(diff)·새 파일·쉘 명령을 사용자가 확인 후 실행. 이번만/세션 동안/거부, 시간 초과 시 자동 거부 | `src/server/services/approval-service.ts`, `src/components/chat/approval-card.tsx` |
| 쓰기 Tool | `propose_patch`(원문→새 내용 교체, diff 표시), `write_file`, 적용 전 원본 백업 | `src/server/tools/write/write-tools.ts` |
| 쉘 Tool | 규칙 기반 정책 엔진(거부 규칙 → 구체적 규칙 → 기본값), 쉘 없이 직접 실행, 시뮬레이터 | `src/server/tools/shell/*` |
| 가상 Agent 모델 | IDE에서 `agent/docs`, `agent/data` 모델로 서버 Agent 전체 실행 | `src/server/services/gateway-service.ts` |
| MCP 서버 | `/mcp` (Streamable HTTP, 상태 없는 JSON) – 문서 검색·데이터 질의 Tool 제공 | `src/server/mcp/mcp-service.ts` |
| DB | Node 내장 SQLite(`node:sqlite`) + FTS5, 마이그레이션, 트랜잭션 | `src/server/db/database.ts`, `src/server/repositories/document-repository.ts` |

### Phase 3 – 운영·관리

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 모델 관리 | `data/models` 스캔 → GGUF 헤더로 자동 채움(구조·양자화·컨텍스트·크기) → 정책 검사(이름·라이선스·토크나이저) → 등록. 사용 중·기본 모델 삭제 보호, 휴지통 이동, 백그라운드 SHA-256 검증, 벤치마크(토큰/초) | `src/server/services/model-admin-service.ts`, `src/server/models/gguf-reader.ts`, `/admin/models` |
| 하드웨어 등급 | T0(CPU) ~ T3 판정, RAM·GPU 변경 감지 시 관리 화면에 안내(권장 모델·설정) | `src/server/services/tier-service.ts` |
| 정책 설정 화면 | 설정 파일 위에 관리자 정책을 덮어씀: 실행 상한·잠금 항목·쉘 모드·요청 수 제한·토큰 한도·기본 모델 | `src/server/services/policy-service.ts`, `/admin/settings` |
| 로그인·역할 | 단일 모드는 자동 관리자, 다중 모드는 로그인 필수(admin/user). scrypt 해시, HttpOnly 세션 쿠키(발급 IP 고정·무활동 만료), 연속 실패 잠금 | `src/server/services/auth-service.ts`, `/login` |
| 사용자별 작업 폴더 | `workspace/users/<아이디>` + 읽기 전용 `shared/`(관리자만 쓰기). 쉘 정책의 역할도 로그인 사용자 기준 | `src/server/workspace.ts`, `src/server/tools/path-guard.ts` |
| 작업 폴더 선택 | 채팅 입력란의 📁 버튼(또는 관리 → 채팅 설정)에서 경로 제한 최상위 위치를 확인하고, 이번 대화에 쓸 하위 폴더를 고르거나 새 폴더를 만든다. 고르면 모든 Tool·플러그인이 그 폴더 안에서만 동작한다(요청의 `workDir`). 마지막 선택은 브라우저에 기억 | `src/components/workspace/*`, `src/server/services/workspace-service.ts`, `/api/workspace/folders` |
| 컬렉션 권한 | 개인 컬렉션(소유자만) / 공유 컬렉션(관리자 작성, 전체 또는 지정 사용자 읽기) | `src/server/documents/collection-access.ts` |
| API 키 | 사용자가 직접 발급(`lak_…`, 권한 범위·만료·폐기), 키 원문은 저장하지 않음(SHA-256) | `src/server/services/api-key-service.ts`, `/ide` |
| 접속 제한 | 운영 서버가 허용 IP(CIDR) 검사, 단일 모드 127.0.0.1 / 다중 모드 0.0.0.0 바인딩, 방화벽 스크립트 | `scripts/server.mjs`, `scripts/setup-firewall.ps1` |
| 대기열 공정성 | 대화형 > 백그라운드 우선순위, 사용자별 번갈아 처리(웹+IDE), 사용자당 동시 실행 수, 일일 토큰 한도 | `src/server/queue/inference-queue.ts`, `src/server/services/usage-service.ts` |
| 감사·사용량 | Tool 호출·승인·로그인·설정 변경·모델 관리 기록, 실행 기록, 게이트웨이 사용량을 DB에 저장하고 화면에서 조회. 관리자는 감사 로그·실행 기록을 기간 지정 삭제하거나 전체 초기화할 수 있다(삭제 사실은 감사 로그에 남음) | `src/server/repositories/audit-repository.ts`, `/admin/audit`, `/account`, `DELETE /api/admin/logs` |

### Phase 4 – 고도화

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 품질 평가 자동화 | 한국어 평가 세트(Tool 선택·문서 질의·데이터 질의)를 실제 Agent로 실행·채점. 임시 컬렉션·데이터를 자동 준비·정리, 세트별 통과율·세부 지표, 모델별 결과 비교. 사용자 채팅이 항상 우선 | `src/server/services/eval-service.ts`, `src/server/eval/eval-cases.ts`, `eval/`, `/admin/eval` |
| 컨텍스트 요약 | 프롬프트가 컨텍스트의 70%를 넘으면 오래된 대화·Tool 결과를 LLM으로 요약(JSON Schema 강제). 출처 번호 보존, 원문은 `recall_tool_result` Tool로 다시 조회. 실패하면 기존 생략 방식으로 대체 | `src/server/agent/context-compressor.ts` |
| PPTX 보강 | 실제 슬라이드 순서, 슬라이드 제목, 표(마크다운), 발표자 노트, 숨김 슬라이드 표시 | `src/server/documents/parsers/pptx-parser.ts` |
| OCR 기울기 보정 | 투영 프로파일로 ±10° 기울기를 추정해 바로 세운 뒤 OCR, 보정 각도를 검토 화면에 표시 | `src/server/documents/ocr/deskew.ts` |
| OCR VLM 보정 | 저신뢰 페이지를 채팅이 한가할 때 이미지 입력 모델(mmproj)로 다시 읽음. Tesseract와 비슷하면 자동 채택, 다르면 검토 화면에 후보로 표시(기본 꺼짐) | `src/server/services/ocr-correction-service.ts` |
| IDE 자동완성 | `/v1/completions` FIM(별도 llama-server, `/infill`). 0.5초 넘게 기다리면 빈 결과로 즉시 응답, `models:completion` 권한, IDE 설정 예시에 자동 반영(기본 꺼짐, T2 이상 권장) | `src/server/services/completion-service.ts`, `src/app/v1/completions/route.ts` |
| 플러그인 Tool | `plugins/<id>/plugin.json`으로 사내 스크립트·API를 Tool로 연결. 관리자 승인 + 폴더 전체 무결성 해시(파일이 바뀌면 재승인), 쉘 없이 실행, 허용 호스트만 호출, 위험도별 승인. 기본 제공: 영업일 계산, 문서 비교(`compare_documents`), 엑셀 내보내기(`export_to_excel`), 차트 이미지(`render_chart`) | `src/server/services/plugin-service.ts`, `src/server/plugins/*`, `plugins/`, `/admin/plugins` |
| 관리자 대시보드 | 상단 **운영 경고**(아래 표), 7일 일별 사용 추이(웹·IDE), 문서·OCR 처리 현황(검토 필요·기울기 보정·VLM), 자동완성·플러그인 상태, 최근 품질 평가 | `src/components/admin/admin-dashboard.tsx`, `src/components/admin/operational-warnings.tsx` |
| 오프라인 업데이트 | `npm run package`로 파일별 SHA-256 매니페스트·라이선스 목록·실행/업데이트 배치 파일이 든 패키지 생성. `update.bat`이 **서명 검증** → 무결성 검사 → 백업 → 교체(설정·사용자 파일 보존) → 되돌리기 지원. DB는 마이그레이션 직전 자동 백업 | `scripts/build-package.mjs`, `scripts/apply-update.mjs`, `scripts/sign-package.mjs` |

### 후속 보강 – 보안·운영 (코드·보안 리뷰 반영)

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| git 실행 강화 | 악성 저장소 설정(`core.fsmonitor`, diff/filter 드라이버, 훅, 페이저, 별칭, 프로토콜 등)으로 `git status/diff/log`만 실행해도 프로그램이 실행되는 경로를 차단. 환경변수(`GIT_CONFIG_COUNT`)·명령줄 `-c` 안전 설정 주입, `--no-ext-diff --no-textconv`·하위 모듈 무시, 저장소 설정 사전 검사로 드라이버·별칭 무력화, 작업 폴더 밖 `core.worktree`는 거부 | `src/server/tools/shell/git-hardening.ts` |
| 쉘 정책 보강 | 위험한 git 옵션(`-c`, `-C`, `--exec-path`, `--output`, `--ext-diff`, `--no-index` 등) 내장 거부, PowerShell 방식에서 따옴표 안의 `$`·백틱 거부 | `src/server/tools/shell/shell-policy-engine.ts` |
| 업데이트 패키지 서명 | Ed25519 `manifest.sig`. 설치본 공개키가 있으면 서명 필수(우회 없음), 패키지가 공개키를 바꿀 수 없음 (아래 "업데이트 패키지 서명") | `scripts/gen-signing-key.mjs`, `scripts/sign-package.mjs`, `scripts/apply-update.mjs` |
| 스트리밍 업로드 | multipart를 메모리에 올리지 않고 임시 파일(`data/tmp/uploads`)로 흘려 받음. 파일당 크기·파일 수(`rag.maxFilesPerUpload`)·요청 전체 한도를 넘는 즉시 중단하고 임시 파일 정리 | `src/server/http/multipart-upload.ts` |
| 압축 폭탄 방어 | DOCX·XLSX·PPTX·HWPX(ZIP)를 풀기 전에 원본 크기 확인(전체: 업로드 한도×10, 100MB~1GB / 항목 256MB), 필요한 항목만 풀기 | `src/server/documents/parsers/zip-guard.ts` |
| 문서 처리 안정성 | 같은 문서 동시 처리 방지, 동시 업로드 경합은 `CONFLICT`, 청크별 임베딩 모델 기록(DB 스키마 v4), 사람이 고친 OCR 페이지는 VLM 결과로 덮지 않음, PDF는 OCR 동안 한 번만 열기 | `src/server/services/document-service.ts`, `src/server/db/database.ts` |
| 벡터 검색 성능 | 현재 모델 벡터를 연속 행렬로 캐시하고 top-k 선택 | `src/server/services/search-service.ts` |
| 로그인·API 키 | 없는 계정도 더미 해시 검증(응답 시간으로 계정 존재 노출 방지), IP별 실패 제한(`users.loginIpMaxFailures`·`loginIpWindowMin`), 강등·비활성화 시 키 권한 축소·폐기, 단일 모드에서 틀린 키 거부 | `src/server/services/auth-service.ts`, `src/server/services/api-key-service.ts` |
| 플러그인·MCP | 승인 후 바뀐 플러그인은 실행 시점에 거부(재승인 필요), 폴더 안 링크·정션 오류 처리. MCP 배치 상한(`mcp.maxBatchSize`), 배치 안의 호출마다 요청 수 제한 | `src/server/plugins/plugin-runner.ts`, `src/server/mcp/mcp-service.ts` |
| Agent·Tool | 사용자별 동시 실행 수 자리 선예약(경합 방지), A,B,A,B 번갈아 반복 감지, `search_code` 정규식을 Worker에서 실행해 ReDoS 차단, JSON 모드 Tool 결과 주입 방지 | `src/server/services/agent-service.ts`, `src/server/agent/loop-detector.ts`, `src/server/tools/builtin/regex-worker.ts` |
| 런타임 | llama-server 실행마다 무작위 `--api-key`(로그 마스킹), 외부 서버용 `externalApiKey`, 시작/종료 경합 처리, 모델 전환 실패 시 이전 모델 복구, 게이트웨이 패스스루 필드 허용 목록·`max_tokens` 상한 | `src/server/services/runtime-service.ts`, `src/server/runtime/llama-server-args.ts` |
| 설정 파일 오류 | 실행 중 `agent.config.jsonc`를 잘못 고치면 마지막 정상 설정으로 계속 동작하고, 대시보드 운영 경고에 파일 경로·줄·열 표시 | `src/server/services/config-service.ts` |
| 운영 경고 | 대시보드 상단에 설정 파일 오류, 플러그인 재승인 필요·형식 오류를 모아 표시 | `src/server/services/operational-warnings-service.ts` |
| 로그 보존 | llama-server 로그를 날짜별 파일(`llama-server-YYYY-MM-DD.log`)로 나누고, 마지막 기록 후 `logs.retentionDays`(기본 5일, 0이면 무기한)가 지난 `.log`/`.jsonl` 자동 삭제(시작 시 + 6시간마다) | `src/server/logs/log-retention.ts` |
| 서버 시작 작업 | Node.js 런타임에서만 시작 작업 실행(폴더 생성, 설정 검사, 로그 정리, 문서 처리 재개, 플러그인 검색, 하드웨어 변경 감지, 임베딩·자동완성 서버 백그라운드 시작 등) | `src/instrumentation.ts`, `src/instrumentation-node.ts` |

### 설계서와 다르게 구현한 부분

| 항목 | 설계서 | 구현 | 이유 |
|---|---|---|---|
| 벡터 검색 | sqlite-vec | 임베딩을 BLOB으로 저장하고 메모리에서 코사인 계산 | 확장(.dll) 반입 불필요, 단일 PC 규모에서 충분히 빠름 |
| SQLite 드라이버 | better-sqlite3 | Node 내장 `node:sqlite` | 네이티브 모듈 빌드·반입 불필요 (Node 22.13 이상 필요) |
| 키워드 검색 | FTS5 trigram | unicode61(접두어) + trigram 병행 | 2글자 단어(연차, 휴가)와 조사(연차는, 연차를) 처리 |
| 코드 수정 Tool | unified diff 입력 | "원문 → 새 내용" 목록 입력, 서버가 diff 생성 | 작은 모델은 줄 번호가 정확한 diff를 잘 만들지 못함 |
| MCP | `@modelcontextprotocol/sdk` | 필요한 메서드만 직접 구현 | Tool 제공만 필요하고 외부 의존성 최소화 |
| 비밀번호 해시 | bcrypt | Node 내장 scrypt | 네이티브 모듈 반입 불필요, 동등한 보안 수준 |
| 모델 목록 저장 | models.jsonc 수정 | DB 저장, 처음 실행 때 models.jsonc를 읽어 채움 | 화면에서 추가·삭제 시 주석 있는 JSONC를 안전하게 고치기 어려움 |
| 허용 IP 검사 | 방화벽 | 방화벽 + 앱 서버(`scripts/server.mjs`) 이중 검사 | Next.js 라우트에서는 실제 접속 IP를 알 수 없어 사용자 정의 서버가 위조 불가능한 헤더로 전달 |
| DB 마이그레이션 | Drizzle | `PRAGMA user_version` 기반 자체 마이그레이션 + 실행 직전 `VACUUM INTO` 백업 | 의존성 최소화, Phase 1부터 쓰던 방식 유지 |
| 평가 정확도 지표 | 모델 등록 시 자동 실행 | 관리 화면에서 관리자가 시작 | T1에서 수십 문항 실행에 수십 분이 걸려 등록 흐름을 막지 않도록 분리 |
| 플러그인 | 코드 플러그인(`tools/plugins/`) | 선언형 매니페스트 + command(node/exe)·http 실행 | 앱 프로세스 안에서 임의 코드를 불러오지 않아 격리·감사가 쉬움 |

## 폴더 구조

```
config/                 설정 파일 (JSONC, 항목별 주석 포함)
  agent.config.jsonc    환경설정 (실행 상한, 런타임, 임베딩, RAG, OCR, 승인, 쉘 정책, MCP, 사용자, 네트워크, 컨텍스트 요약, 자동완성, 플러그인, 평가, 로그 보존)
  update-public-key.pem 업데이트 패키지 서명 검증용 공개키 (npm run gen:signkey로 생성, 선택)
  models.jsonc          모델 등록 목록 (채팅·임베딩·자동완성) – 처음 실행 때 DB로 옮겨짐
src/
  instrumentation.ts    서버 시작 훅 (Node.js 런타임에서만 instrumentation-node.ts 실행)
  app/                  화면((app)/: 채팅·문서·IDE 연동·내 계정·관리, login/)과 Controller(api/*, v1/*, mcp/)
  server/               Service · Repository · Provider (레이어드 아키텍처)
    container.ts        의존성 주입 구성
    db/                 SQLite 연결·마이그레이션
    documents/          파서(PDF/DOCX/XLSX/PPTX/HWPX/이미지, ZIP 한도 검사), OCR 엔진, 청커
    http/               multipart 스트리밍 업로드, 인증 보조
    logs/               로그 날짜별 분리·보존 기간 관리
    tools/              Tool (공통·파일·데이터·문서·쓰기·쉘, git 실행 강화)
    models/             GGUF 헤더 읽기
    eval/               평가 문항 형식·채점
    plugins/            플러그인 매니페스트·실행기
  shared/               서버·브라우저 공용 Zod 스키마와 타입
  components/, stores/  React 컴포넌트, Zustand 스토어
scripts/                운영 서버(server.mjs), 방화벽 설정, 패키지 생성·업데이트 적용·서명, 개발 보조 스크립트
eval/                   품질 평가 세트(*.jsonl)와 평가용 문서·데이터(fixtures/)
plugins/                플러그인 Tool (plugins/README.md: business-days, doc-compare, xlsx-export, chart-image)
tests/                  단위·통합 테스트 (가짜 LLM·임베딩·OCR, 메모리 DB)
data/                   모델·작업 폴더·DB·문서 원본·로그 (data/README.md)
bin/                    llama.cpp, Tesseract 등 반입 바이너리 (bin/README.md)
```

## npm 스크립트

`package.json`은 주석을 쓸 수 없어 여기서 설명합니다.

| 명령 | 설명 |
|---|---|
| `npm run dev` | 개발 서버 (http://127.0.0.1:3000, 코드 변경 즉시 반영) |
| `npm run build` | 운영 빌드 (`.next/standalone` 생성) |
| `npm start` | 운영 실행 (`scripts/start-standalone.mjs` → `scripts/server.mjs`, 허용 IP 검사 포함) |
| `npm test` | 테스트 (Vitest, 16개 파일 226개) |
| `npm run typecheck` / `npm run lint` | 타입 검사 / ESLint (`any` 금지 포함) |
| `npm run mock:llama` | 모의 llama-server (채팅·임베딩·자동완성·VLM·요약, 모델 없이 전체 흐름 확인용) |
| `npm run package` | 오프라인 배포·업데이트 패키지 생성 (`npm run build` 후, 아래 "폐쇄망 반입 패키지" 참고) |
| `npm run gen:apikey` | 설정 파일용 API 키와 해시 생성 (Phase 3부터는 IDE 연동 화면에서 사용자가 직접 발급 권장) |
| `npm run gen:signkey` | 업데이트 패키지 서명 키(Ed25519) 생성. 개인키 `keys/update-signing-private.pem`, 공개키 `config/update-public-key.pem` (아래 "업데이트 패키지 서명" 참고) |

## 빠른 시작

### A. 모델 없이 동작 확인 (개발 PC)

1. `config/agent.config.jsonc`에서 다음을 바꿉니다.
   - `runtime.manageProcess` → `false`
   - `embedding.manageProcess` → `false`, `embedding.externalBaseUrl` → `"http://127.0.0.1:8081"` (모의 서버가 임베딩도 제공)
2. 터미널 1: `npm run mock:llama`
3. 터미널 2: `npm run dev`
4. http://127.0.0.1:3000/documents 에서 컬렉션을 만들고 문서를 올린 뒤, 채팅에서 "문서 모드"로 질문합니다.

### B. 실제 모델로 실행 (폐쇄망 PC)

1. `bin/README.md`대로 llama.cpp, (선택) Tesseract를 `bin/`에 반입합니다.
2. 채팅 모델과 임베딩 모델 GGUF를 `data/models/`에 넣습니다. 파일명은 `config/models.jsonc`의 `file`과 같아야 합니다.
3. `npm start`로 실행하고 화면 상단에서 모드를 고른 뒤 **[모델 시작]** 을 누릅니다. 임베딩 서버는 문서를 처음 올리거나 검색할 때 자동으로 시작됩니다.
4. 쉘 Tool은 기본 꺼짐입니다. 쓰려면 `shell.mode`를 `"enabled"`로 바꾸거나 **관리 → 설정**에서 켜고, **관리 → 채팅 설정**의 **쉘 정책 시뮬레이터**로 규칙을 확인하세요.
5. 새 모델은 GGUF 파일을 `data/models/`에 복사한 뒤 **관리 → 모델 → [폴더 스캔]** 에서 등록합니다(정책 검사 자동 수행).

### C. 다중 사용자 모드 (약 4명)

1. `config/agent.config.jsonc`에서 `"mode": "multi"`로 바꾸고, `network.allowedIps`에 사용자 PC 주소를 넣습니다. 예: `["192.168.10.0/24"]`
2. 관리자 권한 PowerShell에서 방화벽 규칙을 만듭니다: `.scriptssetup-firewall.ps1 -AllowedIps 192.168.10.0/24`
3. `npm start` 후 **서버 PC에서** http://127.0.0.1:3000/login 을 열어 첫 관리자 비밀번호를 정합니다. (보안을 위해 다른 PC에서는 첫 설정을 할 수 없습니다.)
4. **관리 → 사용자**에서 사용자를 만들고, 사용자별 일일 토큰 한도를 정합니다.
5. 공유 문서는 관리자가 **문서** 화면에서 "공유 컬렉션"으로 만들고 읽기 권한(전체/지정 사용자)을 줍니다.
6. 실행 상한·잠금 항목·쉘 모드는 **관리 → 설정**에서 바꿉니다. 설정 파일 값 위에 덮어쓰며, 칸을 비워 두면 설정 파일 값을 따릅니다.
7. HTTP 운영이므로 사내망 밖으로 포트를 열지 마세요. 세션 쿠키는 발급 IP에 묶여 있어 다른 PC에서 재사용할 수 없습니다.

## IDE 연결 (VS Code / IntelliJ – Continue 등)

| 용도 | 설정 |
|---|---|
| 코드 채팅·Agent 모드 | OpenAI 호환 공급자, apiBase `http://127.0.0.1:3000/v1`, model `local/quality` 또는 `local/fast` |
| 사내 문서 질의 | 같은 apiBase, model `agent/docs` (서버가 검색·인용까지 수행, 답변 끝에 출처) |
| 데이터 질의 | model `agent/data` |
| IDE Agent가 문서 Tool 직접 호출 | MCP 서버 `http://127.0.0.1:3000/mcp` (streamable-http) |

- 화면 상단 **IDE 연동**에서 API 키를 발급하면 이 서버 주소와 키가 채워진 Continue 설정 예시가 나옵니다.
- 키는 `Authorization: Bearer <키>`로 보냅니다. MCP도 같은 키를 씁니다(권한 범위 `mcp:read` 필요). 다중 사용자 모드에서는 키가 항상 필요합니다.
- 다른 PC에서 접속할 때는 주소의 `127.0.0.1`을 서버 PC의 사내 IP로 바꿉니다.
- IDE 경로에서는 승인이 필요한 Tool(파일 쓰기·쉘)이 제외됩니다.
- **탭 자동완성**(Phase 4): 관리자가 `completion.enabled`를 켜고 자동완성 모델(CodeGemma 2B 등)을 반입하면, IDE 연동 화면의 설정 예시에 `local/completion`(`roles: [autocomplete]`)이 추가됩니다. API 키에 `models:completion` 권한이 필요합니다.

## 폐쇄망 반입 패키지 만들기 (외부망 PC) – Phase 4

1. `npm ci` → `npm run build` → `npm run package -- --node <Portable Node.js 폴더>`
   - 선택: `--with-bin`(llama.cpp·Tesseract 포함), `--with-models`(GGUF 포함), `--zip`(zip 압축)
2. 결과: `dist/local-ai-agent-<버전>/` (`.next/standalone`에 DuckDB·sharp·canvas 네이티브 모듈과 pdfjs 파일 포함)
   - `manifest.json`: 파일별 SHA-256. 화면에 출력되는 **manifest.json의 SHA-256 값**을 반입 매체와 별도 경로로 전달해 위변조를 확인합니다.
   - `THIRD_PARTY_LICENSES.txt`: 포함된 npm 패키지 라이선스 목록. 첫 줄의 "[검토 필요]" 항목을 보안·법무 검토에 사용합니다.
3. 폐쇄망 PC
   - **새로 설치**: 폴더를 원하는 위치(예: `C:\ai\local-ai-agent`)에 복사 → `start.bat` (처음 실행 때 `config.default/`가 `config/`로 복사됨)
   - **업데이트**: 서버를 끈 뒤 새 패키지 폴더에서 `update.bat C:\ai\local-ai-agent`
     - 무결성 검사 → `backups/update-<이전버전>-<시각>/`에 프로그램·DB 백업 → 프로그램 교체
     - `config/`, `data/`는 그대로 두고, `eval/`·`plugins/`는 없는 파일만 추가합니다. 새 설정 항목은 기본값이 적용되며 `config.default/`에서 주석을 확인할 수 있습니다.
     - DB 스키마는 첫 실행 때 자동으로 바뀌고, 그 직전에 `data/backups/app-v<버전>-<시각>.db`로 한 번 더 백업됩니다.
     - 문제가 있으면: `node scripts\apply-update.mjs --target <설치 폴더> --rollback <백업 폴더>`
   - 반입 직후 검사만: 패키지 폴더에서 `node scripts\apply-update.mjs --verify-only` (`--target <설치 폴더>`를 함께 주면 서명까지 검사)

### 업데이트 패키지 서명 (Ed25519)

파일별 SHA-256만으로는 manifest.json과 파일을 **함께** 바꾼 패키지를 막을 수 없습니다. 서명을 쓰면 개인키를 가진 사람만 "정상 업데이트"를 만들 수 있습니다. (Node.js 내장 crypto만 사용, 추가 패키지 없음)

1. **키 만들기 (한 번만, 외부망 빌드 PC 또는 서명 전용 PC)**: `npm run gen:signkey`
   - 개인키: `keys/update-signing-private.pem` (`--private <경로>`로 바꿀 수 있음)
   - 공개키: `config/update-public-key.pem` → 패키지의 `config.default/`에 들어가 새 설치본에 함께 배포됩니다.
   - 화면에 나오는 **공개키 지문(SHA-256)** 을 기록해 둡니다.
2. **개인키 보관**: 만든 즉시 인터넷이 끊긴 보안 USB·서명 전용 PC 등 안전한 오프라인 위치로 옮기고 프로젝트 폴더에서는 지웁니다.
   - `keys/`, `*-private.pem`은 `.gitignore`에 등록되어 있습니다. Git·공유 폴더·패키지에 절대 넣지 마세요(`config/`에 개인키가 있으면 `npm run package`가 중단됩니다).
   - 개인키가 유출되면 새 키를 만들고(`--force`) 모든 설치본의 `config\update-public-key.pem`을 직접 교체해야 합니다.
3. **서명하기**
   - 패키지를 만들면서: `LAA_SIGNING_KEY=<개인키 경로> npm run package` (PowerShell: `$env:LAA_SIGNING_KEY="E:\keys\update-signing-private.pem"; npm run package`) → `manifest.sig` 생성
   - 이미 만든 패키지에 따로 서명(서명 전용 PC에서): `node scripts\sign-package.mjs <패키지 폴더> --key <개인키 경로>`
   - `LAA_SIGNING_KEY`가 없으면 **"서명하지 않은 패키지"** 경고가 출력됩니다.
4. **폐쇄망 PC에서 검사** (`apply-update.mjs`)
   - 설치 폴더에 `config\update-public-key.pem`이 **있으면** `manifest.sig`가 반드시 있어야 하고 그 공개키로 검증되어야 합니다. 서명이 없거나 틀리면 **아무 파일도 복사하기 전에** 중단합니다(우회 옵션 없음).
   - 공개키가 **없으면**(이전 버전 설치본) 경고만 출력하고 진행합니다. 패키지 안의 공개키는 믿지 않으므로 자동 설치하지 않습니다. 출력된 지문을 빌드 담당자에게 받은 값과 대조한 뒤 `config.default\update-public-key.pem`을 설치 폴더 `config\`로 직접 복사하세요. 그다음 업데이트부터 서명이 필수가 됩니다.
   - 검증에는 항상 **설치 폴더의 공개키**를 씁니다. 업데이트는 `config/`를 덮어쓰지 않으므로 패키지가 공개키를 바꿀 수 없습니다.
   - **권장 실행 방법**: `update.bat`·`apply-update.mjs`도 패키지에 들어 있어 패키지째 바꿔치기되면 검사 코드도 바뀔 수 있습니다. 서명 기능이 있는 버전이 설치된 뒤에는 **설치된 쪽 스크립트**로 새 패키지를 검사·적용하세요.
     `node C:\ai\local-ai-agent\scripts\apply-update.mjs --package <새 패키지 폴더> --target C:\ai\local-ai-agent`
     - `node`는 PC에 설치된 Node.js를 씁니다. 설치 폴더의 `node\node.exe`는 업데이트 중 교체 대상이라 실행 중에 잠기므로, 쓰려면 다른 폴더에 복사해서 실행하세요. 패키지 안의 `node\`는 검사 전이라 쓰지 마세요.
     - 첫 서명 도입 업데이트는 이전 설치본에 `--package` 옵션이 없으므로 패키지의 `update.bat`을 쓰고, manifest.json SHA-256을 직접 대조하세요.

## 알려진 제약

- 대화 내용은 서버에 저장되지 않습니다. 새로고침하면 사라집니다(실행 기록·사용량은 DB에 남아 **내 계정**·**관리 → 감사 로그**에서 볼 수 있습니다).
- 실제 llama-server·Tesseract·GTX 1650 환경에서는 아직 검증하지 않았습니다(모의 서버·가짜 엔진으로 검증). 반입한 버전의 플래그는 `llama-server --help`로 확인하세요.
- VLM 보정과 자동완성은 기본 꺼짐입니다. 실제 mmproj·FIM 모델과 GTX 1650에서의 속도는 아직 측정하지 않았습니다.
- 모델 목록(`config/models.jsonc`)은 처음 실행 때만 DB로 옮겨집니다. 이미 설치된 곳에서 새 모델(예: CodeGemma)을 쓰려면 GGUF를 넣고 **관리 → 모델 → [폴더 스캔]** 으로 등록하세요.
- 평가 세트(`eval/`)와 평가용 문서는 가상의 예시입니다. 실제 업무 문서·질문으로 바꿔야 의미 있는 점수가 나옵니다(설계서 §12: 세트당 20~50문항).
- 개발 서버(`npm run dev`)는 허용 IP 검사·바인딩 설정을 적용하지 않습니다. 사내망 운영은 반드시 `npm start`로 하세요.
- HTTPS는 지원하지 않습니다(설계상 HTTP 사내망 운영). 세션 쿠키는 `Secure` 속성 없이 발급됩니다.
- 컨텍스트 요약은 모델이 요약을 만드는 추가 LLM 호출이라 그만큼 시간·토큰이 듭니다. 끄려면 `context.compression`을 `false`로 바꾸세요.
- 단위·통합 테스트와 E2E는 모의 llama-server·가짜 OCR로 검증했습니다. 평가 세트의 점수는 실제 모델로 다시 측정해야 합니다.
- 실행 중 설정 파일을 잘못 고치면 서버는 멈추지 않고 **마지막 정상 설정**으로 동작합니다. 고친 값이 반영되지 않으면 **관리 → 대시보드** 상단의 운영 경고에서 오류 위치(줄·열)를 확인하세요.
- 로그(`data/logs`)는 기본 5일이 지나면 자동으로 지워집니다. 오래 보관해야 하면 `logs.retentionDays`를 늘리거나 `0`(무기한)으로 바꾸세요.
- 앱이 직접 띄우는 llama-server는 실행마다 무작위 API 키를 쓰므로 같은 PC에서도 포트로 직접 호출할 수 없습니다. 외부 llama-server를 쓸 때(`manageProcess: false`)는 그 서버의 `--api-key` 값을 `externalApiKey`에 넣으세요.
- git 실행 강화로 `git status/diff/log`에서 외부 diff·textconv·filter 드라이버·훅·하위 모듈 정보는 쓰지 않습니다(출력이 일반 git과 조금 다를 수 있음).
