# data 폴더

런타임 데이터를 두는 곳입니다. 예제 파일과 이 안내 문서를 빼고는 Git에 올라가지 않습니다(`.gitignore`).

| 경로 | 내용 | 설정 키 |
|---|---|---|
| `models/` | GGUF 모델 파일. 파일명은 `config/models.jsonc`의 `file`과 같아야 합니다. | `paths.modelsDir` |
| `workspace/` | Agent가 읽을 수 있는 작업 폴더. 이 폴더 밖은 접근할 수 없습니다. | `paths.workspaceDir` |
| `workspace/samples/` | 예제 파일 (`sales.csv`, `order.ts`) | - |
| `logs/` | llama-server 날짜별 로그 `llama-server-YYYY-MM-DD.log`, `llama-embedding-…`, `llama-completion-…` (마지막 기록 후 `logs.retentionDays`일, 기본 5일이 지나면 자동 삭제) | `paths.logsDir` |
| `app.db` | [Phase 2] 문서·페이지·청크·검색 색인 (SQLite) | `paths.databaseFile` |
| `documents/` | [Phase 2] 업로드한 문서 원본 (문서 ID별 폴더) | `paths.documentsDir` |
| `backups/` | [Phase 2] 쓰기 Tool이 파일을 바꾸기 전 원본 백업 | `paths.backupsDir` |

> `app.db`와 `documents/`는 함께 백업하세요. DB만 있고 원본이 없으면 OCR 검토 화면의 이미지와 [다시 처리]가 동작하지 않습니다.

## 모델 파일 반입 예시 (현재 PC 권장 구성)

```
data/models/
├─ gemma-3-4b-it-Q4_K_M.gguf                 (빠른 모드, 약 2.5GB)
└─ Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf    (품질 모드, 약 4.9GB)
```

반입 전 외부망에서 SHA-256을 계산해 두세요.

```powershell
Get-FileHash .\Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf -Algorithm SHA256
```

## 실행 기록 보기

실행 기록은 한 줄에 실행 1건(JSON)입니다. DuckDB나 엑셀(파워 쿼리)로 열 수 있습니다.

```sql
-- DuckDB 예시: 종료 사유별 건수와 평균 소요 시간
SELECT stopReason, count(*) AS 건수, avg(stats.elapsedMs) / 1000 AS 평균초
FROM read_json_auto('data/logs/runs-*.jsonl')
GROUP BY 1 ORDER BY 2 DESC;
```
