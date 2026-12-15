# bin 폴더 – 외부 실행 파일 반입 위치

폐쇄망에서는 인터넷으로 내려받을 수 없으므로, 외부망 PC에서 받아 보안 검토를 거친 뒤 이 폴더에 복사합니다.
이 안내 문서를 빼고는 Git에 올라가지 않습니다.

```
bin/
├─ llama-cpu-avx2/        llama.cpp CPU(AVX2) 빌드 – GPU 없는 PC용
│  └─ llama-server.exe (+ DLL)
├─ llama-cuda12/          llama.cpp CUDA 12 빌드 – NVIDIA GPU(GTX 1650 등)용
│  └─ llama-server.exe (+ ggml-cuda.dll, cudart64_12.dll, cublas64_12.dll …)
└─ duckdb-extensions/     (선택) xlsx 읽기용 DuckDB excel 확장
```

## 1. llama.cpp (필수)

1. 외부망에서 llama.cpp GitHub Releases의 Windows 빌드를 받습니다.
   - CPU용: `llama-<버전>-bin-win-cpu-x64.zip`
   - GPU용: `llama-<버전>-bin-win-cuda-12.x-x64.zip`과 같은 릴리스의 `cudart-llama-bin-win-cuda-12.x-x64.zip`(CUDA 런타임 DLL)
2. 압축을 풀어 각각 `llama-cpu-avx2/`, `llama-cuda12/`에 넣습니다. CUDA 빌드 폴더에는 cudart zip의 DLL도 함께 넣습니다.
3. 플래그 이름 확인: `llama-server.exe --help`로 `--flash-attn`, `--cache-reuse`, `--no-webui`, `--jinja`를 지원하는지 확인합니다.
   지원하지 않는 플래그가 있으면 `config/agent.config.jsonc`의 `runtime.flashAttn`, `runtime.cacheReuse`, `runtime.extraArgs`를 조정합니다.
4. GPU PC에는 NVIDIA 드라이버(Windows 527.41 이상, CUDA 12 지원)만 설치되어 있으면 됩니다(CUDA Toolkit 불필요). `backend: "auto"`에서는 드라이버가 없거나 CUDA 12를 지원하지 않거나, CUDA 빌드 실행이 실패하면(보안 차단·DLL 누락 등) 앱이 자동으로 CPU 빌드로 실행하고 화면에 이유를 표시합니다. VRAM이 작은 GPU(예: GTX 1650 4GB)는 모델 일부 레이어만 GPU에 올립니다. `npm run diagnose`로 GPU 인식 여부와 드라이버 버전을 확인할 수 있습니다.

## 2. Tesseract OCR (Phase 2, 스캔 PDF·이미지 문서)

```
bin/tesseract/
├─ tesseract.exe (+ DLL)
└─ tessdata/
   ├─ kor.traineddata        한국어 (필수)
   ├─ eng.traineddata        영어 (필수)
   ├─ kor_vert.traineddata   세로쓰기 (선택)
   └─ osd.traineddata        방향 감지 (선택)
```

1. 외부망에서 Tesseract 5 Windows 빌드(Apache-2.0)를 설치하거나 압축본을 받아 `bin/tesseract/`에 실행 파일과 DLL을 복사합니다.
2. 학습 데이터는 정확도가 높은 `tessdata_best` 저장소의 `kor`, `eng`를 권장합니다(속도가 중요하면 `tessdata_fast`).
3. 확인: `bin\tesseract\tesseract.exe --version`, `bin\tesseract\tesseract.exe --list-langs --tessdata-dir bin\tesseract\tessdata`
4. 경로는 `config/agent.config.jsonc`의 `ocr.tesseractPath`, `ocr.tessdataDir`로 바꿀 수 있습니다.
5. Tesseract가 없어도 앱은 동작합니다. 스캔 페이지는 "검토 필요"로 표시되고, 반입 후 문서 화면의 [다시 처리]로 OCR을 실행할 수 있습니다.

## 3. 임베딩 모델 (Phase 2, 문서 의미 검색)

임베딩 서버는 채팅과 같은 `llama-server.exe`를 `--embedding` 옵션으로 하나 더 실행합니다(앱이 자동 관리).
모델 파일만 `data/models/`에 반입하면 됩니다. 예: `embeddinggemma-300m-Q8_0.gguf` (약 0.3GB)
파일명·지시문은 `config/models.jsonc`의 `kind: "embedding"` 항목과 같아야 합니다.

## 4. DuckDB excel 확장 (선택, xlsx 파일 분석 시)

DuckDB는 xlsx를 읽을 때 excel 확장을 인터넷에서 자동 설치하려 합니다. 폐쇄망에서는 미리 반입해야 합니다.

1. 외부망 PC에서 이 프로젝트와 같은 DuckDB 버전으로 확장을 설치합니다.
   ```
   node -e "import('@duckdb/node-api').then(async m=>{const i=await m.DuckDBInstance.create(':memory:',{extension_directory:'bin/duckdb-extensions'});const c=await i.connect();await c.run('INSTALL excel');console.log('ok')})"
   ```
2. 생성된 `bin/duckdb-extensions/` 폴더를 통째로 반입합니다.
3. 확장이 없으면 xlsx 질의는 "CSV로 저장해 사용하세요" 안내와 함께 실패하고, CSV·Parquet·JSON은 그대로 동작합니다.
