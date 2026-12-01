"use client";

/**
 * 현재 사용자 컨텍스트 – [Phase 3]
 * =============================================================================
 * (app) 레이아웃(서버 컴포넌트)이 세션을 확인한 뒤 사용자 정보를 내려 준다.
 * 화면 컴포넌트는 useCurrentUser()로 이름·역할·운영 모드를 읽어 메뉴·버튼을 보여 주거나 숨긴다.
 * (권한 검사 자체는 항상 서버 API가 다시 한다. 화면 숨김은 편의 기능일 뿐이다.)
 */
import { createContext, useContext, type ReactNode } from "react";
import type { AuthUser } from "@/shared/schemas/auth";

interface CurrentUserValue {
  user: AuthUser;
  /** 운영 모드 (single: 로그아웃·비밀번호 메뉴 숨김) */
  mode: "single" | "multi";
}

const CurrentUserContext = createContext<CurrentUserValue | null>(null);

export function CurrentUserProvider({ value, children }: { value: CurrentUserValue; children: ReactNode }) {
  return <CurrentUserContext.Provider value={value}>{children}</CurrentUserContext.Provider>;
}

export function useCurrentUser(): CurrentUserValue {
  const value = useContext(CurrentUserContext);
  if (!value) throw new Error("CurrentUserProvider 밖에서 useCurrentUser를 호출했습니다.");
  return value;
}
