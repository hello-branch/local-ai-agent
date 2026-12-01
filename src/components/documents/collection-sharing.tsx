"use client";

/**
 * CollectionSharing – 공유 컬렉션의 읽기 권한 편집 (관리자 전용) – [Phase 3]
 * =============================================================================
 * - "모든 사용자"를 켜면 전원이 읽을 수 있다.
 * - 끄면 체크한 사용자만 읽을 수 있다. (관리자는 항상 읽기·쓰기 가능)
 * - 저장: PUT /api/collections/:id/sharing
 * 쓰기(문서 업로드·삭제)는 관리자만 가능하다. 개인 컬렉션은 소유자만 접근하므로 이 편집기가 없다.
 */
import { Share2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { mutate, useApiData } from "@/lib/use-api";
import type { UserInfo } from "@/shared/schemas/auth";
import type { CollectionInfo } from "@/shared/schemas/document";

export function CollectionSharing({ collection, onSaved }: { collection: CollectionInfo; onSaved: () => void }) {
  const users = useApiData<UserInfo[]>("/api/admin/users");
  const [sharedWithAll, setSharedWithAll] = useState(collection.sharedWithAll);
  const [granted, setGranted] = useState<Set<string>>(new Set(collection.grantedUserIds));
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // 다른 컬렉션을 선택하면 편집 상태를 그 컬렉션 값으로 되돌린다.
  useEffect(() => {
    setSharedWithAll(collection.sharedWithAll);
    setGranted(new Set(collection.grantedUserIds));
    setMessage(null);
  }, [collection.id, collection.sharedWithAll, collection.grantedUserIds]);

  const toggle = (id: string) =>
    setGranted((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const save = async () => {
    setSaving(true);
    const error = await mutate(`/api/collections/${collection.id}/sharing`, "PUT", {
      sharedWithAll,
      grantedUserIds: sharedWithAll ? [] : [...granted],
    });
    setSaving(false);
    setMessage(error ? { ok: false, text: error } : { ok: true, text: "저장했습니다." });
    if (!error) onSaved();
  };

  // 관리자는 항상 접근 가능하므로 목록에서 뺀다.
  const candidates = (users.data ?? []).filter((u) => u.role !== "admin");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <Share2 className="size-4" aria-hidden />
          공유 설정
        </CardTitle>
        <CardDescription>읽기 권한만 부여합니다. 문서 업로드·삭제는 관리자만 할 수 있습니다.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={sharedWithAll} onChange={(e) => setSharedWithAll(e.target.checked)} />
          모든 사용자에게 공개
        </label>
        {!sharedWithAll && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md border p-2">
            {users.error && <p className="text-xs text-destructive">{users.error}</p>}
            {candidates.length === 0 && !users.error && <p className="text-xs text-muted-foreground">일반 사용자가 없습니다.</p>}
            {candidates.map((u) => (
              <label key={u.id} className="flex items-center gap-1.5">
                <input type="checkbox" checked={granted.has(u.id)} onChange={() => toggle(u.id)} />
                {u.displayName} <span className="text-xs text-muted-foreground">({u.username})</span>
              </label>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void save()} disabled={saving}>
            저장
          </Button>
          {message && <span className={message.ok ? "text-xs text-success" : "text-xs text-destructive"}>{message.text}</span>}
        </div>
      </CardContent>
    </Card>
  );
}
