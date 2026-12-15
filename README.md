# 로컬 AI Agent (폐쇄망용)

인터넷이 차단된 사내망에서 로컬 LLM(llama.cpp `llama-server`)으로 동작하는 **Tool 사용 AI Agent**입니다.
브라우저에서 질문하면 서버가 로컬 모델을 호출하고, 모델이 요청한 Tool(파일 읽기, 문서 검색, SQL 질의, 셸 명령 등)을 실행하는 과정을 반복해 답을 만듭니다.

- **하나의 앱**: Next.js 15 App Router 단일 앱 안에 웹 UI, Agent 서버, OpenAI 호환 IDE 게이트웨이, MCP 서버가 함께 들어 있습니다.
- **폐쇄망 전제**: 외부 서비스 호출이 없고, 새 npm 의존성(특히 네이티브 모듈)을 최소화했습니다. SQLite는 `node:sqlite`, 비밀번호는 내장 scrypt, MCP는 직접 구현입니다.
- **저사양 대상**: i7-8700K / RAM 16GB / GTX 1650 4GB에서 8B급 모델을 쓰도록 GPU 레이어 자동 계산, RAM 가드, 컨텍스트 요약 등을 갖췄습니다.
- **설계 기준**: `docs/DESIGN.md`(v0.5). 현재 Phase 1~4가 구현되어 있습니다(아래 [구현 범위](#구현-범위-phase별)).

## 목차

1. [주요 기능](#주요-기능)
2. [요구 사항](#요구-사항)
3. [빠른 시작](#빠른-시작)
4. [다른 PC에서 접속 (다중 사용자 모드)](#다른-pc에서-접속-다중-사용자-모드)
5. [관리 메뉴](#관리-메뉴)
6. [IDE 연결](#ide-연결-vs-code--intellij--continue-등)
7. [폐쇄망 반입 패키지와 업데이트](#폐쇄망-반입-패키지와-업데이트)
8. [문제 해결](#문제-해결)
9. [개발자 안내](#개발자-안내) (npm 스크립트, 폴더 구조, 아키텍처, 테스트)
10. [구현 범위 (Phase별)](#구현-범위-phase별)
11. [설계서와 다르게 구현한 부분](#설계서와-다르게-구현한-부분)
12. [알려진 제약](#알려진-제약)

## 주요 기능

| 영역 | 할 수 있는 일 |
|---|---|
| 채팅 Agent | 업무 모드(일반·문서·코드·데이터)별 Tool로 질문에 답합니다. 실행 과정(Tool 호출·결과)이 실시간으로 보이고, 언제든 중지할 수 있습니다. |
| 문서 검색(RAG) | PDF·DOCX·XLSX·PPTX·HWPX·이미지·텍스트를 올리면 OCR·색인 후 단어+3글자+의미 검색으로 찾아 **[n] 출처 번호**와 함께 답합니다. |
| 데이터 질의 | CSV·Excel·Parquet 파일을 DuckDB로 읽어 SELECT 질의로 집계합니다(인터넷 접근 차단). |
| 코드·파일 작업 | 코드 검색, 수정 제안(diff), 새 파일 쓰기, 규칙 기반 셸 명령. 쓰기·셸은 **사용자 승인** 후 실행됩니다. |
| IDE 연동 | VS Code·IntelliJ(Continue 등)에서 OpenAI 호환 API·MCP로 연결하고, 탭 자동완성도 쓸 수 있습니다. |
| 운영·관리 | 모델 등록·정책 검사, 사용자·권한, 실행 상한, 접속 허용 PC, 감사 로그, 품질 평가, 플러그인, 오프라인 업데이트 |

## 요구 사항

| 항목 | 내용 |
|---|---|
| OS | Windows 10/11 (셸 Tool·방화벽 스크립트·배치 파일 기준) |
| Node.js | **22.13 이상** (`node:sqlite` 사용). 오프라인 패키지에는 Portable Node.js를 함께 넣을 수 있습니다. |
| 추론 엔진 | llama.cpp `llama-server.exe` (CPU AVX2용, CUDA 12용) → `bin/` (`bin/README.md`) |
| OCR (선택) | Tesseract (한국어 학습 데이터 포함) → `bin/` |
| 모델 | 채팅 모델 GGUF, 임베딩 모델 GGUF (선택: 자동완성·VLM 모델) → `data/models/` |
| 권장 사양 | RAM 16GB, NVIDIA GPU 4GB 이상 (없으면 CPU로 동작, 느림) |

> **Windows 스마트 앱 컨트롤 주의**: llama-server.exe와 DuckDB·sharp·canvas 네이티브 모듈은 코드 서명이 없어, 스마트 앱 컨트롤(또는 WDAC)이 켜진 PC에서 차단될 수 있습니다. [문제 해결](#문제-해결)을 참고하세요.

## 빠른 시작

### A. 모델 없이 동작 확인 (개발 PC)

모의 llama-server로 채팅·임베딩·자동완성·VLM·요약 흐름을 모두 확인할 수 있습니다.

1. `npm ci`
2. `config/agent.config.jsonc`에서 다음을 바꿉니다.
   - `runtime.manageProcess` → `false`
   - `embedding.manageProcess` → `false`, `embedding.externalBaseUrl` → `"http://127.0.0.1:8081"` (모의 서버가 임베딩도 제공)
   - 처음에는 `"mode": "single"`(로그인 없이 이 PC만)이 편합니다.
3. 터미널 1: `npm run mock:llama`
4. 터미널 2: `npm run dev` → http://127.0.0.1:3000
5. **문서** 화면에서 컬렉션을 만들고 파일을 올린 뒤, 채팅에서 "문서" 모드로 질문합니다.

### B. 실제 모델로 실행 (폐쇄망 PC)

1. `bin/README.md`대로 llama.cpp와 (선택) Tesseract를 `bin/`에 넣습니다.
2. 채팅·임베딩 모델 GGUF를 `data/models/`에 넣습니다. 파일명은 `config/models.jsonc`의 `file`과 같아야 합니다.
3. `npm run build` → `npm start` (기본 포트 3000, `PORT` 환경변수로 변경)
4. 화면 상단에서 모드(빠른 모드/품질 모드)를 고르고 **[모델 시작]** 을 누릅니다. 로드에 수십 초가 걸리며, 실패하면 원인과 llama-server 로그가 화면에 표시됩니다. 임베딩 서버는 문서를 처음 올리거나 검색할 때 자동으로 시작됩니다.
5. 새 모델은 GGUF를 `data/models/`에 복사한 뒤 **관리 → 모델 관리 → [폴더 스캔]** 으로 등록합니다(정책 검사 자동 수행).
6. 셸 Tool은 기본 꺼짐입니다. 쓰려면 `shell.mode`를 `"enabled"`로 바꾸거나 **관리 → 정책 설정**에서 켜고, **관리 → 채팅 설정**의 쉘 정책 시뮬레이터로 규칙을 확인하세요.

> `npm run dev`는 127.0.0.1에만 열리고 접속 허용 검사를 하지 않는 **개발 전용**입니다. 실제 운영과 다른 PC 접속은 반드시 `npm start`(또는 패키지의 `start.bat`)로 하세요.

## 다른 PC에서 접속 (다중 사용자 모드)

사내망 약 4명이 함께 쓰는 구성입니다. 다른 PC는 **관리자가 등록한 주소만** 접속할 수 있습니다.

1. `config/agent.config.jsonc`에서 `"mode": "multi"`로 바꿉니다. 바인딩 주소가 자동으로 `0.0.0.0`이 됩니다(`network.bindHost`).
2. 관리자 권한 PowerShell에서 방화벽 규칙을 한 번 만듭니다: `.\scripts\setup-firewall.ps1`
   - 기본값은 같은 서브넷(`LocalSubnet`)에만 앱 포트를 엽니다. 더 좁히려면 `-AllowedIps 192.168.10.21,192.168.10.0/24`
3. `npm run build` → `npm start`. 시작 로그에 이 PC 주소와 "다른 PC에서 접속: http://…" 주소가 표시됩니다.
4. **서버 PC에서** http://127.0.0.1:3000/login 을 열어 첫 관리자 비밀번호를 정합니다. 보안을 위해 첫 설정은 다른 PC에서 할 수 없습니다.
5. **관리 → 접속 허용**에서 다른 PC의 IP 주소나 대역(`192.168.10.0/24`)을 이름과 함께 등록합니다.
   - 에이전트를 실행하는 **이 PC의 주소는 자동으로 허용**됩니다(1분마다 다시 확인해 주소가 바뀌어도 따라감).
   - 등록·삭제는 서버를 다시 시작하지 않아도 **몇 초 안에** 반영되며, 변경 내역은 감사 로그에 남습니다.
   - 설정 파일의 `network.allowedIps`도 함께 적용됩니다(화면에는 읽기 전용으로 표시).
   - 등록하지 않은 PC는 "관리 → 접속 허용에서 등록하세요" 안내와 함께 403을 받습니다.
6. **관리 → 사용자**에서 사용자를 만들고 사용자별 일일 토큰 한도를 정합니다.
7. 공유 문서는 관리자가 **문서** 화면에서 "공유 컬렉션"으로 만들고 읽기 권한(전체/지정 사용자)을 줍니다.

**주의**
- `mode`·바인딩 주소는 서버 시작 때 정해지며, 실행 중 설정 파일을 바꿔도 서버는 시작할 때의 mode로 동작합니다(대시보드에 "다시 시작 필요" 경고 표시). 바꾼 mode는 다시 시작하면 적용됩니다.
- HTTP 운영입니다. 사내망 밖으로 포트를 열지 마세요. 세션 쿠키는 발급 IP에 묶여 있어 다른 PC에서 재사용할 수 없습니다.

## 관리 메뉴

관리자에게만 보이는 **관리** 화면의 메뉴입니다.

| 메뉴 | 내용 |
|---|---|
| 대시보드 | 운영 경고(설정 파일 오류·mode 변경 후 재시작 필요·플러그인 재승인 필요 등), 7일 사용 추이, 문서·OCR 처리 현황, 자동완성·플러그인 상태, 최근 품질 평가, 하드웨어 변경 안내 |
| 모델 관리 | `data/models` 스캔 → GGUF 헤더로 정보 자동 채움 → 정책 검사(중국 모델·비허용 라이선스 차단) → 등록. 휴지통 이동, SHA-256 검증, 벤치마크 |
| 사용자 | 사용자 추가·역할(admin/user)·비활성화·비밀번호 재설정·일일 토큰 한도 |
| 정책 설정 | 설정 파일 위에 덮어쓰는 관리자 정책: 실행 상한·잠금 항목·쉘 모드·요청 수 제한·토큰 한도·기본 모델. 칸을 비우면 설정 파일 값을 따름 |
| 채팅 설정 | 실행 제한(반복 수·토큰·시간) 기본값, 작업 폴더 관리, 쉘 정책 시뮬레이터 (예전 채팅 화면 오른쪽 패널) |
| 접속 허용 | 이 PC 주소(자동 허용), 설정 파일 허용 목록, 등록한 PC 목록(추가·삭제·이름) |
| 플러그인 | `plugins/` 폴더의 플러그인 승인·사용 설정 (파일이 바뀌면 재승인 필요) |
| 품질 평가 | 한국어 평가 세트(Tool 선택·문서 질의·데이터 질의)를 실제 Agent로 실행·채점, 모델별 비교 |
| 감사 로그 | Tool 호출·승인·로그인·설정 변경 기록과 실행 기록 조회. **기간 지정 삭제·전체 초기화**(삭제 사실은 새 감사 기록으로 남음) |

일반 사용자는 **내 계정**에서 비밀번호 변경과 내 사용량을, **IDE 연동**에서 API 키 발급을 할 수 있습니다.

### 관리자 비밀번호를 잊었을 때

- 다른 관리자 계정이 있으면 그 관리자가 **관리 → 사용자**에서 재설정하는 것이 가장 간단합니다.
- 관리자가 한 명뿐이면 **서버를 끈 뒤** `npm run reset:admin`(패키지: `reset-admin.bat`)을 실행합니다.
  1. 서버가 켜져 있으면 중단합니다(설정 포트 기준, `--port`로 지정 가능).
  2. 확인 질문에 `y` (생략: `--yes`)
  3. DB를 `data/backups/app-before-admin-reset-<시각>.db`로 백업한 뒤, 모든 관리자 비밀번호·로그인 잠금·관리자 세션을 초기화합니다. 일반 사용자·문서·기록은 그대로입니다.
  4. 서버를 켜고 **서버 PC에서** `/login`을 열면 최초 관리자 설정 화면이 나옵니다.

## IDE 연결 (VS Code / IntelliJ – Continue 등)

| 용도 | 설정 |
|---|---|
| 코드 채팅·Agent 모드 | OpenAI 호환 공급자, apiBase `http://<서버>:3000/v1`, model `local/quality` 또는 `local/fast` |
| 사내 문서 질의 | 같은 apiBase, model `agent/docs` (서버가 검색·인용까지 수행, 답변 끝에 출처) |
| 데이터 질의 | model `agent/data` |
| IDE Agent가 문서 Tool 직접 호출 | MCP 서버 `http://<서버>:3000/mcp` (streamable-http) |
| 탭 자동완성 | model `local/completion` (`roles: [autocomplete]`) |

- 화면 상단 **IDE 연동**에서 API 키(`lak_…`)를 발급하면 서버 주소와 키가 채워진 Continue 설정 예시가 나옵니다.
- 키는 `Authorization: Bearer <키>`로 보냅니다. MCP도 같은 키를 씁니다(권한 범위 `mcp:read`). 다중 사용자 모드에서는 키가 항상 필요합니다.
- 다른 PC의 IDE는 그 PC가 **접속 허용**에 등록되어 있어야 합니다.
- IDE 경로에서는 승인이 필요한 Tool(파일 쓰기·셸)이 제외됩니다.
- 탭 자동완성은 관리자가 `completion.enabled`를 켜고 자동완성 모델(CodeGemma 2B 등)을 등록해야 하며, API 키에 `models:completion` 권한이 필요합니다(T2 이상 권장).
- 분당 요청 수는 채팅·IDE Agent·MCP(`gateway.maxRequestsPerMinute`, 기본 30)와 자동완성(`completion.maxRequestsPerMinute`, 기본 300)을 따로 셉니다.

## 폐쇄망 반입 패키지와 업데이트

### 패키지 만들기 (외부망 PC)

1. `npm ci` → `npm run build` → `npm run package -- --node <Portable Node.js 폴더>`
   - 선택: `--with-bin`(llama.cpp·Tesseract 포함), `--with-models`(GGUF 포함), `--zip`(zip 압축)
2. 결과: `dist/local-ai-agent-<버전>/`
   - `.next/standalone`(DuckDB·sharp·canvas 네이티브 모듈과 pdfjs 파일 포함), `start.bat`, `update.bat`, `reset-admin.bat`, `diagnose.bat`
   - `manifest.json`: 파일별 SHA-256. 화면에 출력되는 **manifest.json의 SHA-256 값**을 반입 매체와 별도 경로로 전달해 위변조를 확인합니다.
   - `THIRD_PARTY_LICENSES.txt`: 포함된 npm 패키지 라이선스 목록. 첫 줄의 "[검토 필요]" 항목을 보안·법무 검토에 사용합니다.

### 폐쇄망 PC에 설치·업데이트

- **새로 설치**: 폴더를 원하는 위치(예: `C:\ai\local-ai-agent`)에 복사 → `start.bat` (처음 실행 때 `config.default/`가 `config/`로 복사됨)
- **업데이트**: 서버를 끈 뒤 새 패키지 폴더에서 `update.bat C:\ai\local-ai-agent`
  - 서명·무결성 검사 → `backups/update-<이전버전>-<시각>/`에 프로그램·DB(`--with-bin` 패키지면 `bin/`도) 백업 → 새 파일을 임시 폴더에 준비한 뒤 프로그램 교체
  - 교체 도중 실패하면(파일 잠김·디스크 부족 등) 자동으로 이전 상태로 되돌립니다.
  - `config/`, `data/`는 그대로 두고, `eval/`·`plugins/`는 없는 파일만 추가합니다. 새 설정 항목은 기본값이 적용되며 `config.default/`에서 주석을 확인할 수 있습니다.
  - DB 스키마는 첫 실행 때 자동으로 바뀌고, 그 직전에 `data/backups/app-v<버전>-<시각>.db`로 한 번 더 백업됩니다.
  - 되돌리기: `node scripts\apply-update.mjs --target <설치 폴더> --rollback <백업 폴더>` (업데이트로 새로 생긴 프로그램 항목도 지움)
- **반입 직후 검사만**: 패키지 폴더에서 `node scripts\apply-update.mjs --verify-only` (`--target <설치 폴더>`를 함께 주면 서명까지 검사)

### 업데이트 패키지 서명 (Ed25519)

파일별 SHA-256만으로는 manifest.json과 파일을 **함께** 바꾼 패키지를 막을 수 없습니다. 서명을 쓰면 개인키를 가진 사람만 "정상 업데이트"를 만들 수 있습니다(Node.js 내장 crypto만 사용).

1. **키 만들기 (한 번만, 외부망 빌드 PC 또는 서명 전용 PC)**: `npm run gen:signkey`
   - 개인키: `keys/update-signing-private.pem` (`--private <경로>`로 변경 가능)
   - 공개키: `config/update-public-key.pem` → 패키지의 `config.default/`에 들어가 새 설치본에 함께 배포됩니다.
   - 화면에 나오는 **공개키 지문(SHA-256)** 을 기록해 둡니다.
2. **개인키 보관**: 만든 즉시 보안 USB·서명 전용 PC 등 오프라인 위치로 옮기고 프로젝트 폴더에서는 지웁니다.
   - `keys/`, `*-private.pem`은 `.gitignore`에 등록되어 있습니다. Git·공유 폴더·패키지에 절대 넣지 마세요(`config/`에 개인키가 있으면 `npm run package`가 중단됩니다).
   - 개인키가 유출되면 새 키를 만들고(`--force`) 모든 설치본의 `config\update-public-key.pem`을 직접 교체해야 합니다.
3. **서명하기**
   - 패키지를 만들면서: PowerShell `$env:LAA_SIGNING_KEY="E:\keys\update-signing-private.pem"; npm run package` → `manifest.sig` 생성
   - 이미 만든 패키지에 따로 서명: `node scripts\sign-package.mjs <패키지 폴더> --key <개인키 경로>`
   - `LAA_SIGNING_KEY`가 없으면 **"서명하지 않은 패키지"** 경고가 출력됩니다.
4. **폐쇄망 PC에서 검사** (`apply-update.mjs`)
   - 설치 폴더에 `config\update-public-key.pem`이 **있으면** `manifest.sig`가 반드시 있어야 하고 그 공개키로 검증되어야 합니다. 서명이 없거나 틀리면 **아무 파일도 복사하기 전에** 중단합니다(우회 옵션 없음).
   - 공개키가 **없으면**(이전 버전 설치본) 경고만 출력하고 진행합니다. 패키지 안의 공개키는 믿지 않으므로 자동 설치하지 않습니다. 출력된 지문을 빌드 담당자에게 받은 값과 대조한 뒤 `config.default\update-public-key.pem`을 설치 폴더 `config\`로 직접 복사하세요. 그다음 업데이트부터 서명이 필수가 됩니다.
   - 검증에는 항상 **설치 폴더의 공개키**를 씁니다. 업데이트는 `config/`를 덮어쓰지 않으므로 패키지가 공개키를 바꿀 수 없습니다.
   - **권장 실행 방법**: `update.bat`·`apply-update.mjs`도 패키지에 들어 있어 패키지째 바꿔치기되면 검사 코드도 바뀔 수 있습니다. 서명 기능이 있는 버전이 설치된 뒤에는 **설치된 쪽 스크립트**로 새 패키지를 검사·적용하세요.
     `node C:\ai\local-ai-agent\scripts\apply-update.mjs --package <새 패키지 폴더> --target C:\ai\local-ai-agent`
     - `node`는 PC에 설치된 Node.js를 씁니다. 설치 폴더의 `node\node.exe`는 업데이트 중 교체 대상이라 잠기므로, 쓰려면 다른 폴더에 복사해서 실행하세요. 패키지 안의 `node\`는 검사 전이라 쓰지 마세요.
     - 첫 서명 도입 업데이트는 이전 설치본에 `--package` 옵션이 없으므로 패키지의 `update.bat`을 쓰고, manifest.json SHA-256을 직접 대조하세요.

## 문제 해결

먼저 실행 환경 점검을 돌려 보세요: `npm run diagnose` (패키지: `diagnose.bat`). Node 버전, 폴더 구성(설정·모델·`llama-server.exe`), GPU·드라이버, 스마트 앱 컨트롤 상태와 CodeIntegrity 차단 기록, "인터넷에서 받은 파일" 표시, `llama-server.exe` 시험 실행(차단·DLL 누락·CPU 미지원 구분), 네이티브 모듈 로드, 포트, 최근 llama 로그, 브라우저 버전을 확인하고 항목별 해결 방법을 알려 줍니다. `--fix`를 붙이면 "인터넷에서 받은 파일" 표시 제거와 다른 PC에서 가져온 `.next` 개발 캐시 삭제를 자동으로 합니다.

| 증상 | 원인과 조치 |
|---|---|
| 데이터 Tool·이미지 문서·스캔 PDF 처리가 "Windows 보안 정책…이 차단"으로 실패, 또는 [모델 시작]이 바로 실패 | Windows **스마트 앱 컨트롤**이 서명 없는 `duckdb.node`·sharp·canvas·`llama-server.exe`를 차단했을 수 있습니다. 이벤트 뷰어 → 응용 프로그램 및 서비스 로그 → Microsoft → Windows → CodeIntegrity → Operational에서 이벤트 3077을 확인하세요. 조치: 스마트 앱 컨트롤 끄기(Windows 보안 → 앱 및 브라우저 컨트롤) 또는 조직의 WDAC 정책에 설치 폴더 허용 규칙 추가. 네이티브 모듈은 처음 쓸 때 불러오므로, 하나가 막혀도 서버와 다른 기능(텍스트 문서·다른 Tool)은 계속 동작합니다. |
| 다른 PC에서 403 | **관리 → 접속 허용**에 그 PC 주소를 등록하세요. 서버 시작 로그의 "허용 IP"도 확인하세요. |
| 다른 PC에서 아예 연결이 안 됨 | `mode`가 `multi`인지, `npm start`로 실행했는지(`npm run dev`는 127.0.0.1 전용), 방화벽 규칙(`setup-firewall.ps1`)을 만들었는지 확인하세요. |
| 설정 파일을 고쳤는데 반영되지 않음 | 파일 형식 오류이면 **마지막 정상 설정**으로 계속 동작합니다. **관리 → 대시보드** 운영 경고에서 오류 줄·열을 확인하세요. `mode`·바인딩 주소는 다시 시작해야 적용됩니다. |
| 쉘 명령이 "실행 파일에는 경로를 붙일 수 없습니다"로 거부됨 | 승인 규칙 우회를 막기 위해 `.\\tool.bat`처럼 실행 파일에 경로를 붙일 수 없습니다. 프로그램을 PATH에 넣고 이름만 쓰세요(인자의 경로는 괜찮습니다). |
| 모델 로드가 "RAM이 부족합니다"로 실패 | 더 작은 모델·양자화를 쓰거나 `llm.contextSize`·슬롯 수를 줄이세요. GPU 메모리 부족은 레이어를 줄여 자동 재시도합니다. |
| 의미 검색 경고("키워드 검색만 사용했습니다") | 임베딩 서버를 시작하지 못했습니다. `data/logs`의 로그와 임베딩 모델 파일을 확인하세요. 검색은 키워드로 계속됩니다. |
| 관리자 비밀번호 분실 | [관리자 비밀번호를 잊었을 때](#관리자-비밀번호를-잊었을-때) |

## 개발자 안내

### npm 스크립트

`package.json`은 주석을 쓸 수 없어 여기서 설명합니다.

| 명령 | 설명 |
|---|---|
| `npm run dev` | 개발 서버 (http://127.0.0.1:3000, 코드 변경 즉시 반영, 접속 허용 검사 없음) |
| `npm run build` | 운영 빌드 (`.next/standalone` 생성) |
| `npm start` | 운영 실행 (`scripts/start-standalone.mjs` → `scripts/server.mjs`, 접속 허용 검사 포함) |
| `npm test` | 테스트 (Vitest, 26개 파일 294개) |
| `npm run typecheck` / `npm run lint` | 타입 검사 / ESLint (`any` 금지 포함) |
| `npm run mock:llama` | 모의 llama-server (채팅·임베딩·자동완성·VLM·요약) |
| `npm run package` | 오프라인 배포·업데이트 패키지 생성 (`npm run build` 후) |
| `npm run gen:apikey` | 설정 파일용 API 키와 해시 생성 (보통은 IDE 연동 화면에서 사용자가 직접 발급) |
| `npm run gen:signkey` | 업데이트 패키지 서명 키(Ed25519) 생성 |
| `npm run reset:admin` | 관리자 비밀번호 초기화 (서버를 끈 뒤 실행) |
| `npm run diagnose` | 실행 환경 점검과 해결 방법 안내 (`-- --fix`: 자동 수정 가능한 항목 수정) |

특정 테스트만: `npx vitest run tests/tools.test.ts` / `npx vitest run tests/tools.test.ts -t "이름"`

### 폴더 구조

```
config/                 설정 파일 (JSONC, 항목별 주석 포함)
  agent.config.jsonc    환경설정 (모드, 실행 상한, 런타임, 임베딩, RAG, OCR, 승인, 쉘 정책, MCP, 사용자, 네트워크, 컨텍스트 요약, 자동완성, 플러그인, 평가, 로그 보존)
  models.jsonc          모델 등록 목록 – 처음 실행 때만 DB로 옮겨짐 (이후 기준은 DB)
  update-public-key.pem 업데이트 패키지 서명 검증용 공개키 (선택)
src/
  instrumentation.ts    서버 시작 훅 (Node.js 런타임에서만 instrumentation-node.ts 실행)
  app/                  화면((app)/: 채팅·문서·IDE 연동·내 계정·관리, login/)과 Controller(api/*, v1/*, mcp/)
  server/               Service · Repository · Provider (레이어드 아키텍처)
    container.ts        의존성 주입 구성 (Composition Root)
    agent/              실행 상한, 반복 감지, 컨텍스트 요약, 인용 번호
    db/                 SQLite 연결·마이그레이션
    documents/          파서(PDF/DOCX/XLSX/PPTX/HWPX/이미지, ZIP 한도 검사), OCR, 청커
    http/               API 응답 규약, 인증, SSE, multipart 스트리밍 업로드
    logs/               로그 날짜별 분리·보존 기간 관리
    tools/              Tool (공통·파일·데이터(DuckDB)·문서·쓰기·쉘, git 실행 강화)
    models/, eval/, plugins/  GGUF 헤더 읽기, 평가 채점, 플러그인 실행기
  shared/               서버·브라우저 공용 Zod 스키마와 타입
  components/, stores/  React 컴포넌트, Zustand 스토어
scripts/                운영 서버(server.mjs), 방화벽 설정, 패키지 생성·업데이트 적용·서명, reset:admin, 개발 보조
  lib/                  scripts 공용 모듈 (JSONC 설정 읽기, 접속 허용 판정, 관리자 초기화) + 타입 선언(.d.mts)
eval/                   품질 평가 세트(*.jsonl)와 평가용 문서·데이터(fixtures/)
plugins/                플러그인 Tool (plugins/README.md)
tests/                  단위·통합 테스트 (가짜 LLM·임베딩·OCR, 메모리 DB)
docs/                   설계서(DESIGN.md)
data/                   모델·작업 폴더·DB·문서 원본·로그·백업 (data/README.md, 커밋 대상 아님)
bin/                    llama.cpp, Tesseract, DuckDB 확장 등 반입 바이너리 (bin/README.md, 커밋 대상 아님)
```

### 아키텍처 요약

```
Controller (src/app/**/route.ts)  →  Service (src/server/services)  →  Repository / Provider / Tool
```

- `src/server/container.ts`가 모든 객체를 만들고 연결합니다. 컨테이너는 `globalThis`에 두어 개발 모드 HMR에서도 llama-server 프로세스·DB 연결이 둘로 나뉘지 않습니다.
- `/api/*`는 `{ success, data | error }` 형식(`handleRoute`·`AppError`), `/v1/*`는 OpenAI 오류 형식, `/mcp`는 JSON-RPC입니다. 오류 판별은 `isAppError()`를 씁니다(경로별 번들 때문에 `instanceof`가 실패할 수 있음).
- 입력 검증은 `src/shared/schemas/*`의 Zod 스키마, 인증은 `requireUser(request)`입니다.
- 모든 LLM 호출은 `InferenceQueue`를 거칩니다(대화형 우선, 사용자별 번갈아 처리).
- Tool은 `src/server/tools/registry.ts`에 등록하고 업무 모드별 Tool 팩(`TOOL_PACKS`)에 넣어야 모델에게 보입니다.
- 운영 서버 `scripts/server.mjs`가 실제 소켓 IP로 접속 허용을 검사하고 `x-laa-client-ip` 헤더를 덮어써 앱에 전달합니다.
- DB 스키마 변경은 `src/server/db/database.ts`의 `MIGRATIONS` 배열 **끝에 추가**합니다(기존 항목 수정 금지). 설정 항목을 추가하면 `src/shared/schemas/config.ts`와 JSONC 주석을 함께 고칩니다.
- 더 자세한 규칙은 `CLAUDE.md`, 실행 흐름 해설은 `docs/코드리뷰_실행흐름_v7.pdf`(로컬 문서)를 참고하세요.

### 테스트

- 실제 llama-server·OCR 없이 동작합니다. `tests/helpers.ts`의 `FakeProvider`, `FakeEmbeddingProvider`, `FakeOcrEngine`, `createTestServices()`(메모리 DB)를 사용합니다.
- 쉘·Tool 보안 영역을 고치면 `tests/fixes-followup-security.test.ts`, `tests/fixes-agent-tools.test.ts`, `tests/phase2-agent.test.ts`, `tests/fixes-high-severity.test.ts`를 반드시 돌리세요.
- DuckDB 테스트(`tests/tools.test.ts`, `tests/fixes-agent-tools.test.ts`의 일부)는 스마트 앱 컨트롤이 켜진 PC에서 실패할 수 있습니다.

## 구현 범위 (Phase별)

### Phase 1 – 코어

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| llama-server 관리 | 하드웨어 감지(nvidia-smi를 PATH·드라이버 설치 위치에서 탐색, 드라이버 CUDA 12 지원 확인), CPU/CUDA 선택, GPU 레이어 자동 계산, RAM 가드, 메모리 부족 시 레이어 줄여 재시도, CUDA 실행 실패 시 CPU 빌드로 대체(backend=auto). 실행마다 무작위 `--api-key`(로그 마스킹), 외부 서버용 `externalApiKey`, 모델 전환 실패 시 이전 모델 복구 | `src/server/services/runtime-service.ts`, `src/server/runtime/*` |
| 모델 정책 | 중국 모델·파생 모델·비허용 라이선스 차단 | `src/server/policy/model-policy-checker.ts` |
| Agent 루프 | Tool 호출 반복, 네이티브 / JSON Schema 두 방식 지원, 자가 교정, A,B,A,B 반복 감지, 사용자별 동시 실행 자리 선예약, JSON 모드 Tool 결과의 프롬프트 주입 방지 | `src/server/services/agent-service.ts`, `src/server/agent/*` |
| 실행 상한 | 반복 횟수, 토큰(응답당·생성·누적), 실행 시간, Tool 호출 수, 상한 도달 시 요약(gracefulStop) | `src/server/agent/run-guard.ts` |
| 데이터·파일 Tool | 현재 시간, 계산기, 파일 목록·읽기, 코드 검색(`search_code` 정규식은 Worker에서 실행해 ReDoS 차단), 데이터 구조 확인·SQL 질의(DuckDB). DuckDB는 처음 쓸 때 불러오고(실패해도 서버·다른 Tool 정상), 확장 자동 설치·원격 파일 시스템을 막아 인터넷에 접근하지 않음 | `src/server/tools/*`, `src/server/tools/builtin/regex-worker.ts`, `src/server/tools/data/duckdb-session.ts` |
| IDE 게이트웨이 | OpenAI 호환 `/v1/models`, `/v1/chat/completions` (허용 목록 필드만 넘기는 패스스루 + Tool 호출 변환) | `src/server/services/gateway-service.ts` |

### Phase 2 – 문서·승인·IDE

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 문서 수집 | TXT/MD/코드(UTF-8·CP949·UTF-16), PDF, DOCX, XLSX, PPTX, **HWPX**, 이미지 → 페이지 → 청크 → 색인 (백그라운드 대기열). 같은 문서 동시 처리 방지, 청크별 임베딩 모델 기록(DB v4) | `src/server/services/document-service.ts`, `src/server/documents/*` |
| 업로드·압축 폭탄 방어 | multipart를 임시 파일(`data/tmp/uploads`)로 흘려 받고 파일당 크기·파일 수·요청 전체 한도를 넘는 즉시 중단. DOCX·XLSX·PPTX·HWPX(ZIP)는 풀기 전에 원본 크기를 확인하고 필요한 항목만 풀기 | `src/server/http/multipart-upload.ts`, `src/server/documents/parsers/zip-guard.ts` |
| OCR | 스캔 페이지 자동 판별 → 300DPI 렌더링 → 전처리 → Tesseract → 신뢰도 낮으면 "검토 필요" + 검토 화면 | `src/server/services/ocr-service.ts`, `src/components/documents/ocr-review.tsx` |
| 하이브리드 검색 | 단어(조사 대응 접두어) + 3글자 + 의미(임베딩) 검색을 RRF로 병합. 의미 검색은 현재 모델 벡터를 연속 행렬로 캐시해 top-k 선택 | `src/server/services/search-service.ts` |
| 인용 | 실행 안에서 고유한 [n] 번호, 답변의 없는 번호 경고, 출처 목록 표시 | `src/server/agent/citation-registry.ts` |
| 임베딩 서버 | 임베딩용 llama-server를 필요할 때 자동 실행 (CPU 전용) | `src/server/services/embedding-service.ts` |
| 승인 | 파일 수정(diff)·새 파일·쉘 명령을 사용자가 확인 후 실행. 이번만/세션 동안(같은 명령·같은 작업 폴더)/거부, 시간 초과 시 자동 거부 | `src/server/services/approval-service.ts`, `src/components/chat/approval-card.tsx` |
| 쓰기 Tool | `propose_patch`(원문→새 내용 교체, diff 표시), `write_file`, 적용 전 원본 백업 | `src/server/tools/write/write-tools.ts` |
| 쉘 Tool | 규칙 기반 정책 엔진(거부 규칙 → 구체적 규칙 → 기본값), 쉘 없이 직접 실행, 시뮬레이터. 위험한 git 옵션(`-c`, `-C`, `--exec-path`, `--output`, `--ext-diff`, `--no-index` 등) 내장 거부, PowerShell 방식에서 따옴표 안의 `$`·백틱 거부 | `src/server/tools/shell/*` |
| git 실행 강화 | 악성 저장소 설정(`core.fsmonitor`, diff/filter 드라이버, 훅, 페이저, 별칭 등)으로 `git status/diff/log`만 실행해도 프로그램이 실행되는 경로 차단. 환경변수·`-c` 안전 설정 주입, 저장소 설정 사전 검사, 작업 폴더 밖 `core.worktree` 거부 | `src/server/tools/shell/git-hardening.ts` |
| 가상 Agent 모델 | IDE에서 `agent/docs`, `agent/data` 모델로 서버 Agent 전체 실행 | `src/server/services/gateway-service.ts` |
| MCP 서버 | `/mcp` (Streamable HTTP, 상태 없는 JSON) – 문서 검색·데이터 질의 Tool 제공. 배치 상한(`mcp.maxBatchSize`, 기본 20)과 배치 안 `tools/call`마다 요청 수 제한 | `src/server/mcp/mcp-service.ts` |
| DB | Node 내장 SQLite(`node:sqlite`) + FTS5, 마이그레이션, 트랜잭션 | `src/server/db/database.ts`, `src/server/repositories/document-repository.ts` |

### Phase 3 – 운영·관리

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 모델 관리 | `data/models` 스캔 → GGUF 헤더로 자동 채움(구조·양자화·컨텍스트·크기) → 정책 검사(이름·라이선스·토크나이저) → 등록. 사용 중·기본 모델 삭제 보호, 휴지통 이동, 백그라운드 SHA-256 검증, 벤치마크(토큰/초) | `src/server/services/model-admin-service.ts`, `src/server/models/gguf-reader.ts`, `/admin/models` |
| 하드웨어 등급 | T0(CPU) ~ T3 판정, RAM·GPU 변경 감지 시 관리 화면에 안내(권장 모델·설정) | `src/server/services/tier-service.ts` |
| 정책 설정 | 설정 파일 위에 관리자 정책을 덮어씀: 실행 상한·잠금 항목·쉘 모드·요청 수 제한·토큰 한도·기본 모델 | `src/server/services/policy-service.ts`, `/admin/settings` |
| 설정 파일 오류 | 실행 중 `agent.config.jsonc`를 잘못 고치면 마지막 정상 설정으로 계속 동작하고 운영 경고에 줄·열 표시 | `src/server/services/config-service.ts`, `src/server/repositories/jsonc-file.ts` |
| 채팅 설정 | 실행 제한 기본값, 작업 폴더, 쉘 정책 시뮬레이터를 관리 화면에서 설정(채팅 화면은 대화에 집중) | `src/components/admin/admin-chat-settings.tsx`, `/admin/chat-settings` |
| 로그인·역할 | 단일 모드는 자동 관리자, 다중 모드는 로그인 필수(admin/user). scrypt 해시, HttpOnly 세션 쿠키(발급 IP 고정·무활동 만료), 연속 실패 잠금, IP별 실패 제한, 없는 계정도 더미 해시로 검증(계정 존재 노출 방지) | `src/server/services/auth-service.ts`, `/login` |
| 관리자 비밀번호 초기화 | 서버를 끈 상태에서 DB 백업 → 관리자 비밀번호·잠금·세션 초기화 → 서버 PC에서만 새 비밀번호 설정 | `scripts/reset-admin-password.mjs`, `scripts/lib/admin-reset.mjs` |
| 사용자별 작업 폴더 | `workspace/users/<아이디>` + 읽기 전용 `shared/`(관리자만 쓰기). 쉘 정책의 역할도 로그인 사용자 기준 | `src/server/workspace.ts`, `src/server/tools/path-guard.ts` |
| 작업 폴더 선택 | 채팅 입력란의 📁 버튼(또는 관리 → 채팅 설정)에서 이번 대화에 쓸 하위 폴더를 고르거나 새로 만든다. 고르면 모든 Tool·플러그인이 그 폴더 안에서만 동작(요청의 `workDir`). 마지막 선택은 브라우저에 기억 | `src/components/workspace/*`, `src/server/services/workspace-service.ts` |
| 컬렉션 권한 | 개인 컬렉션(소유자만) / 공유 컬렉션(관리자 작성, 전체 또는 지정 사용자 읽기) | `src/server/documents/collection-access.ts` |
| API 키 | 사용자가 직접 발급(`lak_…`, 권한 범위·만료·폐기), 키 원문은 저장하지 않음(SHA-256). 강등하면 키 권한 축소, 비활성화하면 키 모두 폐기 | `src/server/services/api-key-service.ts`, `src/server/services/user-service.ts`, `/ide` |
| 접속 허용 | 운영 서버가 실제 소켓 IP를 검사. 이 PC 주소 자동 허용 + 설정 파일 `network.allowedIps` + 관리 화면 등록 목록(DB, 재시작 없이 몇 초 안에 반영, 변경 감사 기록). 단일 모드 127.0.0.1 / 다중 모드 0.0.0.0 바인딩, 방화벽 스크립트(기본 같은 서브넷) | `scripts/server.mjs`, `scripts/lib/ip-access.mjs`, `src/server/services/network-access-service.ts`, `/admin/network`, `scripts/setup-firewall.ps1` |
| 대기열 공정성 | 대화형 > 백그라운드 우선순위, 사용자별 번갈아 처리(웹+IDE), 사용자당 동시 실행 수, 일일 토큰 한도 | `src/server/queue/inference-queue.ts`, `src/server/services/usage-service.ts` |
| 감사·사용량 | Tool 호출·승인·로그인·설정 변경·모델 관리 기록, 실행 기록, 게이트웨이 사용량을 DB에 저장하고 화면에서 조회. 감사 로그·실행 기록 기간 지정 삭제·전체 초기화(삭제 사실은 감사 로그에 남음) | `src/server/repositories/audit-repository.ts`, `/admin/audit`, `/account`, `DELETE /api/admin/logs` |
| 로그 보존 | llama-server 로그를 날짜별 파일로 나누고 `logs.retentionDays`(기본 5일, 0이면 무기한)가 지난 파일 자동 삭제 | `src/server/logs/log-retention.ts` |
| 서버 시작 작업 | Node.js 런타임에서만 시작 작업 실행(폴더 생성, 설정 검사, 로그 정리, 문서 처리 재개, 플러그인 검색, 하드웨어 변경 감지, 임베딩·자동완성 서버 백그라운드 시작) | `src/instrumentation.ts`, `src/instrumentation-node.ts` |
| 실행 환경 점검 | Node 버전, 폴더 구성(설정·모델·`llama-server.exe`), GPU·드라이버, 스마트 앱 컨트롤·CodeIntegrity 차단 기록, "인터넷에서 받은 파일" 표시, `llama-server` 시험 실행, 네이티브 모듈 로드, 포트, 최근 로그, 브라우저 버전을 점검하고 해결 방법 안내(`--fix`로 자동 수정) | `scripts/diagnose.mjs` (`npm run diagnose`, 패키지 `diagnose.bat`) |

### Phase 4 – 고도화

| 기능 | 내용 | 주요 파일 |
|---|---|---|
| 품질 평가 자동화 | 한국어 평가 세트(Tool 선택·문서 질의·데이터 질의)를 실제 Agent로 실행·채점. 임시 컬렉션·데이터 자동 준비·정리, 세트별 통과율·세부 지표, 모델별 비교. 사용자 채팅이 항상 우선 | `src/server/services/eval-service.ts`, `src/server/eval/eval-cases.ts`, `eval/`, `/admin/eval` |
| 컨텍스트 요약 | 프롬프트가 컨텍스트의 70%를 넘으면 오래된 대화·Tool 결과를 LLM으로 요약(JSON Schema 강제). 출처 번호 보존, 원문은 `recall_tool_result` Tool로 다시 조회. 실패하면 기존 생략 방식으로 대체 | `src/server/agent/context-compressor.ts` |
| PPTX 보강 | 실제 슬라이드 순서, 슬라이드 제목, 표(마크다운), 발표자 노트, 숨김 슬라이드 표시 | `src/server/documents/parsers/pptx-parser.ts` |
| OCR 기울기 보정 | 투영 프로파일로 ±10° 기울기를 추정해 바로 세운 뒤 OCR, 보정 각도를 검토 화면에 표시 | `src/server/documents/ocr/deskew.ts` |
| OCR VLM 보정 | 저신뢰 페이지를 채팅이 한가할 때 이미지 입력 모델(mmproj)로 다시 읽음. Tesseract와 비슷하면 자동 채택, 다르면 검토 화면에 후보로 표시(기본 꺼짐). 사람이 고친 페이지는 VLM 결과로 덮지 않음 | `src/server/services/ocr-correction-service.ts` |
| IDE 자동완성 | `/v1/completions` FIM(별도 llama-server, `/infill`). 0.5초 넘게 기다리면 빈 결과로 즉시 응답, 채팅과 별도의 분당 요청 한도, `models:completion` 권한(기본 꺼짐, T2 이상 권장) | `src/server/services/completion-service.ts`, `src/app/v1/completions/route.ts` |
| 플러그인 Tool | `plugins/<id>/plugin.json`으로 사내 스크립트·API를 Tool로 연결. 관리자 승인 + 폴더 전체 무결성 해시(파일이 바뀌면 재승인, 승인 후 바뀐 플러그인은 실행 시점에 거부), 쉘 없이 실행, 허용 호스트만 호출, 위험도별 승인. 기본 제공: 영업일 계산, 문서 비교, 엑셀 내보내기, 차트 이미지 | `src/server/services/plugin-service.ts`, `src/server/plugins/*`, `plugins/`, `/admin/plugins` |
| 관리자 대시보드 | 운영 경고(설정 파일 오류, mode 변경 후 재시작 필요, 플러그인 재승인 필요·형식 오류), 7일 일별 사용 추이(웹·IDE), 문서·OCR 처리 현황, 자동완성·플러그인 상태, 최근 품질 평가 | `src/components/admin/admin-dashboard.tsx`, `src/components/admin/operational-warnings.tsx`, `src/server/services/operational-warnings-service.ts` |
| 오프라인 업데이트 | SHA-256 매니페스트·라이선스 목록·실행/업데이트/초기화/점검 배치 파일이 든 패키지 생성. Ed25519 서명(`manifest.sig`): 설치본 공개키가 있으면 서명 필수(우회 없음), 패키지가 공개키를 바꿀 수 없음. 서명 검증 → 무결성 검사 → 백업 → 임시 폴더 준비 후 교체(실패 시 자동 복구, 설정·사용자 파일 보존) → 되돌리기 | `scripts/build-package.mjs`, `scripts/apply-update.mjs`, `scripts/sign-package.mjs`, `scripts/gen-signing-key.mjs` |

## 설계서와 다르게 구현한 부분

| 항목 | 설계서 | 구현 | 이유 |
|---|---|---|---|
| 벡터 검색 | sqlite-vec | 임베딩을 BLOB으로 저장하고 메모리에서 코사인 계산 | 확장(.dll) 반입 불필요, 단일 PC 규모에서 충분히 빠름 |
| SQLite 드라이버 | better-sqlite3 | Node 내장 `node:sqlite` | 네이티브 모듈 빌드·반입 불필요 (Node 22.13 이상 필요) |
| 키워드 검색 | FTS5 trigram | unicode61(접두어) + trigram 병행 | 2글자 단어(연차, 휴가)와 조사(연차는, 연차를) 처리 |
| 코드 수정 Tool | unified diff 입력 | "원문 → 새 내용" 목록 입력, 서버가 diff 생성 | 작은 모델은 줄 번호가 정확한 diff를 잘 만들지 못함 |
| MCP | `@modelcontextprotocol/sdk` | 필요한 메서드만 직접 구현 | Tool 제공만 필요하고 외부 의존성 최소화 |
| 비밀번호 해시 | bcrypt | Node 내장 scrypt | 네이티브 모듈 반입 불필요, 동등한 보안 수준 |
| 모델 목록 저장 | models.jsonc 수정 | DB 저장, 처음 실행 때 models.jsonc를 읽어 채움 | 화면에서 추가·삭제 시 주석 있는 JSONC를 안전하게 고치기 어려움 |
| 허용 IP 검사 | 방화벽 | 방화벽(같은 서브넷) + 앱 서버(`scripts/server.mjs`)의 PC별 허용 목록. 목록은 설정 파일 + 관리 화면(DB) | Next.js 라우트에서는 실제 접속 IP를 알 수 없어 사용자 정의 서버가 위조 불가능한 헤더로 전달. 관리 화면 등록으로 방화벽을 다시 만지지 않고 PC를 추가 |
| DB 마이그레이션 | Drizzle | `PRAGMA user_version` 기반 자체 마이그레이션 + 실행 직전 `VACUUM INTO` 백업 | 의존성 최소화 |
| 평가 정확도 지표 | 모델 등록 시 자동 실행 | 관리 화면에서 관리자가 시작 | T1에서 수십 문항 실행에 수십 분이 걸려 등록 흐름을 막지 않도록 분리 |
| 플러그인 | 코드 플러그인(`tools/plugins/`) | 선언형 매니페스트 + command(node/exe)·http 실행 | 앱 프로세스 안에서 임의 코드를 불러오지 않아 격리·감사가 쉬움 |

## 알려진 제약

- **대화 내용은 서버에 저장되지 않습니다.** 새로고침하면 사라집니다(실행 기록·사용량은 DB에 남아 **내 계정**·**관리 → 감사 로그**에서 볼 수 있습니다).
- **실제 환경 검증 범위**: 일부 기능만 실제 llama-server로 확인했고, 대부분은 모의 서버·가짜 엔진으로 검증했습니다. Tesseract·GTX 1650 환경과 VLM 보정·자동완성 속도는 아직 측정하지 않았습니다. 반입한 버전의 플래그는 `llama-server --help`로 확인하세요.
- **스마트 앱 컨트롤**: 서명 없는 `llama-server.exe`와 네이티브 모듈(DuckDB·sharp·canvas)이 간헐적으로 차단될 수 있습니다. 차단되면 해당 기능만 원인 안내와 함께 실패하며, 근본 해결은 설치 PC의 정책 예외 또는 코드 서명입니다.
- **HTTPS 미지원**: 설계상 HTTP 사내망 운영입니다. 세션 쿠키는 `Secure` 속성 없이 발급됩니다.
- **mode 변경은 재시작 필요**: 운영 서버는 시작할 때의 mode로 계속 동작합니다. 바꾼 mode는 다시 시작해야 적용됩니다.
- **개발 서버**(`npm run dev`)는 접속 허용 검사·바인딩 설정을 적용하지 않습니다.
- **모델 목록**(`config/models.jsonc`)은 처음 실행 때만 DB로 옮겨집니다. 이후 새 모델은 **관리 → 모델 관리 → [폴더 스캔]** 으로 등록하세요.
- **평가 세트**(`eval/`)와 평가용 문서는 가상의 예시입니다. 실제 업무 문서·질문(세트당 20~50문항)으로 바꿔야 의미 있는 점수가 나옵니다.
- **컨텍스트 요약**은 추가 LLM 호출이라 시간·토큰이 더 듭니다. 끄려면 `context.compression`을 `false`로 바꾸세요.
- **로그 보존**: `data/logs`는 기본 5일이 지나면 자동 삭제됩니다. 감사 로그·실행 기록(DB)은 자동 삭제되지 않으며 **관리 → 감사 로그**에서 직접 정리합니다.
- 앱이 직접 띄우는 llama-server는 실행마다 무작위 API 키를 쓰므로 포트로 직접 호출할 수 없습니다. 외부 llama-server를 쓸 때(`manageProcess: false`)는 그 서버의 `--api-key` 값을 `externalApiKey`에 넣으세요.
- git 실행 강화로 `git status/diff/log`에서 외부 diff·textconv·filter 드라이버·훅·하위 모듈 정보는 쓰지 않습니다(출력이 일반 git과 조금 다를 수 있음).
