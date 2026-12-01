"use client";

/**
 * ApprovalCard – 사용자 승인 요청 카드 (설계서 §8.4 승인 UI)
 * =============================================================================
 * 파일 수정(diff)·새 파일(내용)·쉘 명령을 보여 주고 결정을 받는다.
 *   [이번만 허용] [이 세션 동안 허용(쉘만)] [거부]
 * diff는 추가(+) 줄을 초록, 삭제(-) 줄을 빨강으로 표시한다.
 * 남은 시간이 지나면 서버가 자동으로 거부한다(시간 표시).
 */
import { ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useChatStore, type ApprovalView } from "@/stores/chat-store";

/** diff 줄 색상 */
function DiffView({ text }: { text: string }) {
  return (
    <pre className="max-h-80 overflow-auto rounded bg-card p-2 font-mono text-xs leading-relaxed">
      {text.split("\n").map((line, index) => (
        <div
          key={index}
          className={cn(
            "whitespace-pre-wrap",
            line.startsWith("+") && !line.startsWith("+++") && "bg-success/15 text-success",
            line.startsWith("-") && !line.startsWith("---") && "bg-destructive/10 text-destructive",
            line.startsWith("@@") && "text-primary",
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

/** 남은 시간(초) */
function useRemainingSeconds(expiresAt: string, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return Math.max(0, Math.round((new Date(expiresAt).getTime() - now) / 1_000));
}

const DECISION_LABELS = {
  approve: { label: "허용됨", variant: "success" as const, icon: ShieldCheck },
  approve_session: { label: "세션 동안 허용됨", variant: "success" as const, icon: ShieldCheck },
  deny: { label: "거부됨", variant: "destructive" as const, icon: ShieldX },
  timeout: { label: "시간 초과로 거부됨", variant: "destructive" as const, icon: ShieldX },
};

export function ApprovalCard({ approval }: { approval: ApprovalView }) {
  const respond = useChatStore((state) => state.respondApproval);
  const pending = approval.decision === null;
  const remaining = useRemainingSeconds(approval.expiresAt, pending);
  const decided = approval.decision ? DECISION_LABELS[approval.decision] : null;

  return (
    <div className={cn("rounded-md border text-sm", pending ? "border-warning bg-warning/10" : "bg-muted/40")}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        {pending ? <ShieldAlert className="size-4 text-warning" aria-hidden /> : decided && <decided.icon className="size-4" aria-hidden />}
        <span className="font-medium">{pending ? "승인 필요" : "승인 요청"}: {approval.title}</span>
        {approval.ruleId && <Badge variant="outline">규칙 {approval.ruleId}</Badge>}
        {decided ? (
          <Badge variant={decided.variant} className="ml-auto">
            {decided.label}
          </Badge>
        ) : (
          <span className="ml-auto text-xs text-muted-foreground">{remaining}초 후 자동 거부</span>
        )}
      </div>
      <div className="space-y-2 border-t px-3 py-2">
        {approval.reason && <p className="text-xs text-muted-foreground">모델이 밝힌 이유: {approval.reason}</p>}
        {approval.kind === "diff" ? (
          <DiffView text={approval.detail} />
        ) : (
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-card p-2 font-mono text-xs">{approval.detail}</pre>
        )}
        {pending && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={approval.submitting} onClick={() => void respond(approval.approvalId, "approve")}>
              이번만 허용
            </Button>
            {approval.allowSessionScope && (
              <Button
                size="sm"
                variant="secondary"
                disabled={approval.submitting}
                onClick={() => void respond(approval.approvalId, "approve_session")}
              >
                이 세션 동안 허용
              </Button>
            )}
            <Button
              size="sm"
              variant="destructive"
              disabled={approval.submitting}
              onClick={() => void respond(approval.approvalId, "deny")}
            >
              거부
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
