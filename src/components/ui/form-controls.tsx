/**
 * 폼 입력 컴포넌트 (shadcn/ui 스타일): Input, Textarea, Label, Select
 * =============================================================================
 * React 19에서는 ref를 일반 prop으로 받을 수 있어 forwardRef 없이도
 * React Hook Form의 register()가 반환하는 ref가 그대로 연결된다.
 */
import * as React from "react";
import { cn } from "@/lib/utils";

/** 입력란 공통 스타일 */
const fieldClass =
  "w-full rounded-md border border-input bg-card px-3 text-sm shadow-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { ref?: React.Ref<HTMLInputElement> }) {
  return <input className={cn(fieldClass, "h-9", className)} {...props} />;
}

export function Textarea({
  className,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) {
  return <textarea className={cn(fieldClass, "min-h-[44px] py-2 resize-none", className)} {...props} />;
}

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn("text-xs font-medium text-muted-foreground", className)} {...props} />;
}

/** 기본 select 요소 (외부 라이브러리 없이 접근성 확보) */
export function Select({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { ref?: React.Ref<HTMLSelectElement> }) {
  return <select className={cn(fieldClass, "h-9 pr-8", className)} {...props} />;
}
