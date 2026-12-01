# 플러그인 Tool (Phase 4)

사내 업무 시스템이나 스크립트를 Agent의 Tool로 연결합니다. 앱 코드를 고치거나 다시 빌드할 필요가 없습니다.

## 사용 절차

1. `plugins/<플러그인ID>/` 폴더에 `plugin.json`과 실행 파일을 둡니다. 폴더 이름과 `id`가 같아야 합니다.
2. **관리 → 플러그인**에서 **[다시 검색]** 을 누릅니다.
3. 형식 검사를 통과한 플러그인의 내용(실행 대상, 위험도, 업무 모드)을 확인한 뒤 **[사용]** 을 누릅니다.
4. 채팅에서 해당 업무 모드를 고르면 모델이 플러그인 Tool을 쓸 수 있습니다.

## 안전장치

| 항목 | 동작 |
|---|---|
| 무결성 해시 | 승인할 때 `plugin.json`과 실행 파일의 SHA-256을 저장합니다. 파일이 바뀌면 **변경됨** 상태가 되어 다시 승인하기 전까지 쓰이지 않습니다. |
| 실행 범위 | command 형식은 플러그인 폴더 안의 파일만, 쉘을 거치지 않고 실행합니다(.bat/.cmd 불가). 환경변수는 최소한만 넘깁니다. |
| 호출 범위 | http 형식은 설정 `plugins.allowedHosts`에 있는 호스트만 호출할 수 있습니다. 리다이렉트는 따라가지 않습니다. |
| 위험도 | `safe`는 바로 실행됩니다. `moderate`·`dangerous`는 웹 채팅에서 매번 승인을 받고, IDE·MCP 경로에서는 보이지 않습니다. |
| 기록 | 플러그인 실행도 다른 Tool처럼 실행 기록·감사 로그에 남습니다. |

## plugin.json 형식

```jsonc
{
  "id": "business-days",            // 영문 소문자·숫자·-, 폴더 이름과 같게
  "name": "영업일 계산",
  "version": "1.0.0",
  "description": "플러그인 설명",
  "tools": [
    {
      "name": "count_business_days",  // 영문 snake_case. 기본 Tool 이름과 겹치면 안 됨
      "description": "모델이 읽는 설명 – 언제 쓰는 Tool인지 한국어로 구체적으로",
      "parameters": {                 // JSON Schema 일부: string·number·integer·boolean·배열
        "type": "object",
        "properties": { "from": { "type": "string", "description": "시작일 YYYY-MM-DD" } },
        "required": ["from"]
      },
      "riskLevel": "safe",            // safe / moderate / dangerous
      "modes": ["general", "data"],   // general / docs / code / data
      "type": "command",
      "command": { "runtime": "node", "entry": "count.mjs", "args": [], "timeoutSec": 10 }
    }
  ]
}
```

### command 형식

- `runtime`: `node`(앱의 Node.js로 .js/.mjs/.cjs 실행) 또는 `exe`(.exe 직접 실행)
- 입력: 표준입력으로 인자 JSON 한 줄. `args`에 `"{{인자이름}}"`을 쓰면 명령줄 인자로도 받을 수 있습니다.
- 출력: 표준출력(UTF-8 텍스트)이 그대로 모델에게 전달됩니다. 짧고 명확한 한국어로 쓰세요.
- 오류: 표준오류에 이유를 쓰고 0이 아닌 종료 코드로 끝내면, 그 내용이 모델에게 전달됩니다.
- 환경변수
  - `LAA_USER`: 요청 사용자 아이디
  - `LAA_WORKSPACE`: 작업 폴더 절대 경로. 사용자가 채팅에서 하위 폴더를 고르면 **그 폴더**가 들어옵니다. 파일을 읽고 쓰는 플러그인은 반드시 이 폴더 안으로 경로를 제한하세요(아래 `lib/plugin-io.mjs`의 `resolveInWorkspace` 참고).
  - `LAA_NODE_MODULES`: 앱의 라이브러리 위치. `next.config.ts`의 `serverExternalPackages`에 있는 패키지(exceljs, @napi-rs/canvas, pdfjs-dist 등)만 운영 패키지에 들어 있습니다. `lib/plugin-io.mjs`의 `loadAppModule()`로 불러오세요.

### http 형식

```json
{ "type": "http", "http": { "url": "http://10.0.0.5:8080/api/employee", "method": "GET", "timeoutSec": 10 } }
```

- GET은 인자를 쿼리 문자열로, POST는 JSON 본문으로 보냅니다. 요청 헤더 `X-LAA-User`에 사용자 아이디가 들어갑니다.
- `config/agent.config.jsonc`의 `plugins.allowedHosts`에 `"10.0.0.5:8080"`처럼 호스트를 추가해야 합니다.

## 기본 제공 플러그인

| 플러그인 | Tool | 위험도 | 업무 모드 | 하는 일 |
|---|---|---|---|---|
| `business-days/` | `count_business_days` | safe | 일반·데이터 | 두 날짜 사이의 영업일 수를 계산합니다(`holidays.json`에서 공휴일 관리). |
| `doc-compare/` | `compare_documents` | safe | 일반·문서·코드 | 두 문서(txt·md·csv 등, docx, pptx, hwpx, 글자가 있는 pdf)를 문단 단위로 비교해 수정·추가·삭제를 `[-삭제-]{+추가+}`로 보여 줍니다. 구형 .hwp/.doc는 HWPX/DOCX로 저장한 뒤 비교합니다. |
| `xlsx-export/` | `export_to_excel` | moderate | 일반·데이터 | CSV·JSON 파일이나 JSON·CSV 문자열을 서식(머리글 강조, 틀 고정, 자동 필터, 천 단위·날짜 서식, 합계 행)이 들어간 .xlsx로 저장합니다. 앱의 exceljs를 씁니다. |
| `chart-image/` | `render_chart` | moderate | 일반·데이터·문서 | 막대·선·원 그래프를 PNG(2배 해상도) 또는 SVG로 저장합니다. 계열 색은 정해진 순서(최대 8개)로 배정하고, 원 그래프는 9조각부터 "기타"로 묶습니다. 앱의 @napi-rs/canvas를 쓰고, 없으면 SVG로 저장합니다. |

- 파일을 만드는 플러그인(moderate)은 웹 채팅에서 매번 승인을 받고, IDE·MCP 경로에서는 보이지 않습니다.
- 같은 이름의 파일이 있으면 덮어쓰지 않고 `이름 (2).xlsx`처럼 새 이름으로 저장합니다(`overwrite: true`면 덮어씀).
- 모든 경로는 `LAA_WORKSPACE`(선택한 작업 폴더) 기준이며, `..`·절대 경로·링크로 밖을 가리키면 거부합니다.

### 공용 도우미 파일

`doc-compare`, `xlsx-export`, `chart-image`의 `lib/plugin-io.mjs`(입력·경로 제한·저장 경로·문자 코드·앱 라이브러리 불러오기)와
`xlsx-export`, `chart-image`의 `lib/table.mjs`(CSV·JSON → 표, 숫자·날짜 판별)는 **같은 내용의 복사본**입니다.
무결성 해시를 플러그인 폴더 단위로 계산하므로 다른 폴더의 파일을 불러오지 않게 했습니다.
고칠 때는 복사본을 모두 똑같이 고치고, 관리 화면에서 해당 플러그인을 다시 승인하세요.
