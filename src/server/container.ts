/**
 * 의존성 주입 컨테이너 (Composition Root)
 * =============================================================================
 * 모든 Repository·Service·Provider 객체를 한곳에서 만들고 서로 연결한다.
 * Controller(Route Handler)는 getContainer()로 필요한 서비스를 꺼내 쓴다.
 *
 *   Controller → Service → Repository / Provider
 *
 * 각 클래스는 생성자로 의존성을 받기만 하고 스스로 만들지 않는다.
 * → 테스트에서는 가짜 Provider·메모리 DB를 넣어 같은 서비스를 검증할 수 있다.
 *
 * [싱글턴을 globalThis에 두는 이유]
 * Next.js 개발 모드는 파일이 바뀔 때 모듈을 다시 불러온다(HMR).
 * 모듈 변수에 두면 그때마다 새 RuntimeService가 생겨 llama-server 프로세스가 고아가 되거나
 * 대기열·DB 연결이 둘로 나뉜다. globalThis에 두면 개발 중에도 하나만 유지된다.
 */
import { AppDatabase } from "./db/database";
import { TesseractCliEngine } from "./documents/ocr/ocr-engine";
import { McpService } from "./mcp/mcp-service";
import { LlamaCppCompletionProvider } from "./providers/completion-provider";
import { LlamaCppEmbeddingProvider } from "./providers/embedding-provider";
import { LlamaCppProvider } from "./providers/llama-cpp-provider";
import { InferenceQueue } from "./queue/inference-queue";
import { AuditRepository } from "./repositories/audit-repository";
import { FileConfigRepository } from "./repositories/config-repository";
import { DocumentRepository } from "./repositories/document-repository";
import { EvalRepository } from "./repositories/eval-repository";
import { DbModelRepository } from "./repositories/model-repository";
import { SettingsRepository } from "./repositories/settings-repository";
import { UserRepository } from "./repositories/user-repository";
import { AgentService } from "./services/agent-service";
import { ApiKeyService } from "./services/api-key-service";
import { ApprovalService } from "./services/approval-service";
import { AuthService } from "./services/auth-service";
import { BenchmarkService } from "./services/benchmark-service";
import { CompletionService } from "./services/completion-service";
import { ConfigService, pinnedModeFromEnv } from "./services/config-service";
import { DocumentService } from "./services/document-service";
import { EmbeddingService } from "./services/embedding-service";
import { EvalService } from "./services/eval-service";
import { GatewayService } from "./services/gateway-service";
import { ModelAdminService } from "./services/model-admin-service";
import { ModelService } from "./services/model-service";
import { OcrCorrectionService } from "./services/ocr-correction-service";
import { OcrService } from "./services/ocr-service";
import { OperationalWarningsService } from "./services/operational-warnings-service";
import { PluginService } from "./services/plugin-service";
import { PolicyService } from "./services/policy-service";
import { RuntimeService } from "./services/runtime-service";
import { SearchService } from "./services/search-service";
import { TierService } from "./services/tier-service";
import { ToolService } from "./services/tool-service";
import { UsageService } from "./services/usage-service";
import { UserService } from "./services/user-service";
import { WorkspaceService } from "./services/workspace-service";
import { NetworkAccessService } from "./services/network-access-service";

export interface Container {
  configService: ConfigService;
  modelService: ModelService;
  runtimeService: RuntimeService;
  toolService: ToolService;
  agentService: AgentService;
  gatewayService: GatewayService;
  queue: InferenceQueue;
  // ---- Phase 2 ----
  database: AppDatabase;
  embeddingService: EmbeddingService;
  documentService: DocumentService;
  searchService: SearchService;
  approvalService: ApprovalService;
  mcpService: McpService;
  // ---- Phase 3 ----
  auditRepository: AuditRepository;
  settingsRepository: SettingsRepository;
  authService: AuthService;
  userService: UserService;
  apiKeyService: ApiKeyService;
  policyService: PolicyService;
  usageService: UsageService;
  modelAdminService: ModelAdminService;
  benchmarkService: BenchmarkService;
  tierService: TierService;
  // ---- Phase 4 ----
  completionService: CompletionService;
  pluginService: PluginService;
  /** 작업 폴더 탐색·선택 */
  workspaceService: WorkspaceService;
  /** 접속 허용 PC 관리 (관리 → 접속 허용) */
  networkAccessService: NetworkAccessService;
  ocrCorrectionService: OcrCorrectionService;
  evalService: EvalService;
  documentRepository: DocumentRepository;
  evalRepository: EvalRepository;
  /** 관리자 대시보드 운영 경고 (설정 파일 오류·플러그인 상태) */
  operationalWarningsService: OperationalWarningsService;
}

function createContainer(): Container {
  // ---- 설정 (파일) ----
  const configService = new ConfigService(new FileConfigRepository(), pinnedModeFromEnv());

  // ---- DB와 Repository ----
  const database = new AppDatabase(configService.getPaths().databaseFile);
  const settingsRepository = new SettingsRepository(database);
  const auditRepository = new AuditRepository(database);
  const userRepository = new UserRepository(database);
  const documentRepository = new DocumentRepository(database);
  const evalRepository = new EvalRepository(database);

  // ---- 관리자 정책을 설정 계층에 연결 (설정 파일 위에 덮어쓰기) ----
  const policyService = new PolicyService(configService, settingsRepository, auditRepository);
  configService.setOverlaySource(policyService);

  // ---- 모델·채팅 런타임 ----
  const modelService = new ModelService(new DbModelRepository(database), configService);
  // 대기열은 llama-server 슬롯 수만큼. 모델을 로드할 때 RuntimeService가 실제 값으로 다시 맞춘다.
  const queue = new InferenceQueue(1);
  const runtimeService = new RuntimeService(configService, modelService, queue);
  // 주소를 값이 아닌 함수로 넘겨, 설정 변경(포트 등) 후에도 최신 주소를 쓰게 한다.
  // API 키도 실행마다 바뀌므로 함수로 넘긴다. (앱이 띄운 서버는 실행마다 만든 키, 외부 서버는 설정의 externalApiKey 또는 null)
  const provider = new LlamaCppProvider(
    () => runtimeService.baseUrl,
    () => runtimeService.apiKey,
  );

  // ---- 문서(RAG)·OCR ----
  // 임베딩 서비스 ↔ Provider는 서로 주소를 참조하므로 지연 참조로 연결한다.
  const embeddingRef: { service: EmbeddingService | null } = { service: null };
  const embeddingProvider = new LlamaCppEmbeddingProvider(
    () => embeddingRef.service?.baseUrl ?? "http://127.0.0.1:8082",
    () => embeddingRef.service?.apiKey ?? null,
  );
  const embeddingService = new EmbeddingService(configService, modelService, embeddingProvider);
  embeddingRef.service = embeddingService;
  const ocrEngine = new TesseractCliEngine(() => {
    const { ocr } = configService.get();
    const paths = configService.getPaths();
    return {
      tesseractPath: paths.tesseractPath,
      tessdataDir: paths.tessdataDir,
      languages: ocr.languages,
      psm: ocr.psm,
      pageTimeoutSec: ocr.pageTimeoutSec,
    };
  });
  const ocrService = new OcrService(configService, ocrEngine);
  const searchService = new SearchService(configService, documentRepository, embeddingService);
  const documentService = new DocumentService(configService, documentRepository, ocrService, embeddingService, searchService);

  // ---- 사용자·인증 ----
  const authService = new AuthService(configService, userRepository, auditRepository);
  const apiKeyService = new ApiKeyService(configService, userRepository, auditRepository, authService);
  const userService = new UserService(userRepository, auditRepository, documentService, configService);
  const usageService = new UsageService(configService, userRepository, auditRepository);

  // ---- Agent·Tool·승인 ----
  const approvalService = new ApprovalService();
  // [Phase 4] 관리자가 승인한 플러그인 Tool을 업무 모드에 함께 등록
  const pluginService = new PluginService(configService, settingsRepository, auditRepository);
  const toolService = new ToolService(configService, { search: searchService, documents: documentService }, pluginService);
  const agentService = new AgentService(
    configService,
    runtimeService,
    toolService,
    provider,
    queue,
    auditRepository, // 실행 기록·Tool 감사 로그를 DB에 저장
    approvalService,
    {
      assertWithinQuota: (user) => usageService.assertWithinQuota(user),
      userDefaults: (userId) => policyService.getUserSettings(userId),
    },
  );

  // ---- IDE 연동 ----
  const gatewayService = new GatewayService(configService, runtimeService, provider, queue, agentService, {
    authenticate: (token, ip) => apiKeyService.authenticate(token, ip),
    assertWithinQuota: (user) => usageService.assertWithinQuota(user),
    recordUsage: (record) => auditRepository.addGatewayUsage(record),
  });
  const mcpService = new McpService(configService, toolService);
  // 채팅 화면의 작업 폴더 선택 (하위 폴더 목록·새 폴더)
  const workspaceService = new WorkspaceService(configService, auditRepository);
  const networkAccessService = new NetworkAccessService(configService, settingsRepository, auditRepository);

  // ---- 관리 ----
  const modelAdminService = new ModelAdminService(configService, modelService, runtimeService, documentRepository, auditRepository);
  const benchmarkService = new BenchmarkService(configService, modelService, runtimeService, toolService, provider, queue, auditRepository);
  const tierService = new TierService(settingsRepository, modelService);

  // ---- [Phase 4] 고도화 ----
  // 코드 자동완성: 별도 llama-server (주소는 설정 변경 반영을 위해 지연 참조)
  const completionRef: { service: CompletionService | null } = { service: null };
  const completionProvider = new LlamaCppCompletionProvider(
    () => completionRef.service?.baseUrl ?? "http://127.0.0.1:8083",
    () => completionRef.service?.apiKey ?? null,
  );
  const completionService = new CompletionService(configService, modelService, completionProvider);
  completionRef.service = completionService;
  // 저신뢰 OCR 페이지 VLM 보정 (채팅 모델이 mmproj와 함께 실행 중일 때 백그라운드로)
  const ocrCorrectionService = new OcrCorrectionService(configService, runtimeService, provider, queue, documentRepository, documentService);
  // 품질 평가 자동화
  const evalService = new EvalService(configService, agentService, documentService, evalRepository, modelService, runtimeService, auditRepository);
  // 관리자 대시보드 상단 경고 (이미 알고 있는 상태만 모음)
  const operationalWarningsService = new OperationalWarningsService(configService, pluginService);

  return {
    configService,
    modelService,
    runtimeService,
    toolService,
    agentService,
    gatewayService,
    queue,
    database,
    embeddingService,
    documentService,
    searchService,
    approvalService,
    mcpService,
    auditRepository,
    settingsRepository,
    authService,
    userService,
    apiKeyService,
    policyService,
    usageService,
    modelAdminService,
    benchmarkService,
    tierService,
    completionService,
    pluginService,
    workspaceService,
    networkAccessService,
    ocrCorrectionService,
    evalService,
    documentRepository,
    evalRepository,
    operationalWarningsService,
  };
}

/** globalThis에 컨테이너를 보관하기 위한 타입 확장 */
const globalForContainer = globalThis as typeof globalThis & { __localAiAgentContainer?: Container };

/** 컨테이너 조회 (최초 호출 시 생성) */
export function getContainer(): Container {
  globalForContainer.__localAiAgentContainer ??= createContainer();
  return globalForContainer.__localAiAgentContainer;
}
