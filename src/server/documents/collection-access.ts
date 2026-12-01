/**
 * 컬렉션 접근 규칙 (설계서 §6.1 권한 표) – [Phase 3]
 * =============================================================================
 * DocumentService(관리)와 SearchService(검색)가 같은 규칙을 쓰도록 한곳에 둔다.
 *
 *   읽기 : 관리자 / 소유자 / 공유 컬렉션(모두 공개이거나 권한을 받은 사용자)
 *   쓰기 : 관리자 / 소유자   (공유 컬렉션의 쓰기는 관리자만)
 */
import type { AuthUser } from "@/shared/schemas/auth";
import type { CollectionInfo } from "@/shared/schemas/document";

type AccessFields = Pick<CollectionInfo, "ownerId" | "sharedWithAll" | "grantedUserIds">;

export function canReadCollection(user: AuthUser, collection: AccessFields): boolean {
  if (user.role === "admin" || collection.ownerId === user.id) return true;
  return collection.ownerId === null && (collection.sharedWithAll || collection.grantedUserIds.includes(user.id));
}

export function canWriteCollection(user: AuthUser, collection: AccessFields): boolean {
  return user.role === "admin" || collection.ownerId === user.id;
}
