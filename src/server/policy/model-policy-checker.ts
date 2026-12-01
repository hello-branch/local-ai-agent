/**
 * ModelPolicyChecker – 모델 등록 정책 검사 (설계서 §4.1)
 * =============================================================================
 * 요구사항: "중국 모델 사용 금지" + "허용 라이선스만 사용"
 *
 * 검사 항목
 *   1) 개발사 국가 코드가 금지 목록(CN)에 있는지
 *   2) 모델 ID·이름·개발사·베이스 모델·파일명에 금지 키워드가 있는지
 *      → 파생 모델(예: DeepSeek-R1-Distill-Llama, Qwen 기반 파인튜닝)도 베이스 모델이나
 *        이름에 원본 이름이 남아 있으면 걸러진다.
 *   3) 라이선스가 허용 목록에 있는지
 *
 * 키워드 비교 방식
 *   텍스트를 소문자로 바꾼 뒤 영문·숫자·점 이외의 문자로 잘라 "단어" 목록을 만들고,
 *   금지 키워드로 "시작하는" 단어가 있으면 위반으로 본다.
 *   예) "Qwen2.5-7B" → ["qwen2.5", "7b"] → "qwen"으로 시작 → 위반
 *       "kanana-1.5-8b" → ["kanana", "1.5", "8b"] → 위반 아님
 *   단순 부분 문자열 비교를 쓰지 않는 이유: "yi" 같은 짧은 키워드가
 *   다른 단어 중간에 우연히 들어 있는 경우(오탐)를 줄이기 위함.
 *
 * ※ 이 검사는 "등록 정보에 적힌 내용" 기준이다. 반입 전 보안 검토에서 실제 계보를 확인하고,
 *   Phase 3에서는 GGUF 헤더(general.base_model.*)도 함께 검사한다.
 */
import type { ModelEntry } from "@/shared/schemas/model";
import type { AgentConfig } from "@/shared/schemas/config";

type ModelPolicy = AgentConfig["modelPolicy"];

/** 텍스트를 비교용 단어 목록으로 분리 */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((token) => token.length > 0);
}

/** 검사 결과 */
export interface PolicyCheckResult {
  passed: boolean;
  /** 위반 사유 (한국어 설명) */
  violations: string[];
}

export class ModelPolicyChecker {
  constructor(private readonly policy: ModelPolicy) {}

  check(model: ModelEntry): PolicyCheckResult {
    const violations: string[] = [];

    // 1) 개발사 국가
    const country = model.vendorCountry.toUpperCase();
    if (this.policy.deniedVendorCountries.map((c) => c.toUpperCase()).includes(country)) {
      violations.push(`금지된 개발사 국가입니다: ${country}`);
    }

    // 2) 금지 키워드 – 어느 필드에서 걸렸는지 함께 알려 준다.
    const fields: [string, string][] = [
      ["id", model.id],
      ["displayName", model.displayName],
      ["vendor", model.vendor],
      ["baseModel", model.baseModel],
      ["file", model.file],
    ];
    const keywords = this.policy.deniedKeywords.map((k) => k.toLowerCase());
    for (const [field, value] of fields) {
      const tokens = tokenize(value);
      const hit = keywords.find((keyword) => tokens.some((token) => token.startsWith(keyword)));
      if (hit) {
        violations.push(`금지 키워드 '${hit}'가 ${field}("${value}")에 포함되어 있습니다.`);
      }
    }

    // 3) 라이선스
    const license = model.license.toLowerCase();
    const allowed = this.policy.allowedLicenses.map((l) => l.toLowerCase());
    if (!allowed.includes(license)) {
      violations.push(`허용되지 않은 라이선스입니다: ${model.license} (허용: ${allowed.join(", ")})`);
    }

    return { passed: violations.length === 0, violations };
  }

  /**
   * [Phase 3] GGUF 헤더 문자열(이름·베이스 모델·토크나이저·아키텍처) 검사
   * 등록 정보에 적지 않은 계보가 헤더에 남아 있는 경우(예: tokenizer "qwen2")를 잡아낸다.
   */
  checkTexts(texts: string[]): string[] {
    const keywords = this.policy.deniedKeywords.map((k) => k.toLowerCase());
    const violations: string[] = [];
    for (const text of texts) {
      const tokens = tokenize(text);
      const hit = keywords.find((keyword) => tokens.some((token) => token.startsWith(keyword)));
      if (hit) violations.push(`GGUF 헤더에 금지 키워드 '${hit}'가 있습니다("${text}").`);
    }
    return violations;
  }
}
