/**
 * ESLint 설정 (Flat Config)
 *
 * - Next.js 권장 규칙(core-web-vitals)과 TypeScript 규칙을 사용한다.
 * - 프로젝트 원칙에 따라 `any` 사용을 오류로 처리한다.
 * - eslint-config-next 15는 아직 레거시(eslintrc) 형식이므로 FlatCompat으로 변환해 불러온다.
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

// ESM에는 __dirname이 없으므로 현재 파일 경로에서 직접 계산한다.
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 레거시 설정(extends 문자열)을 Flat Config 배열로 바꿔 주는 도우미
const compat = new FlatCompat({ baseDirectory: __dirname });

const eslintConfig = [
  // 검사 제외 대상: 빌드 산출물, 의존성, 런타임 데이터, 반입 바이너리
  {
    ignores: [".next/**", "node_modules/**", "data/**", "bin/**", "dist/**", "next-env.d.ts"],
  },

  // Next.js 권장 규칙 + TypeScript 규칙
  ...compat.extends("next/core-web-vitals", "next/typescript"),

  // 프로젝트 공통 규칙
  {
    rules: {
      // any 타입 사용 금지 (프로젝트 원칙)
      "@typescript-eslint/no-explicit-any": "error",
      // 사용하지 않는 변수는 오류. 단, `_`로 시작하는 이름은 의도적으로 무시한 것으로 본다.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
];

export default eslintConfig;
