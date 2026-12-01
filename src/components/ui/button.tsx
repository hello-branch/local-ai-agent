/**
 * Button – shadcn/ui 스타일 버튼
 * =============================================================================
 * shadcn/ui는 CLI로 컴포넌트 소스를 프로젝트에 복사하는 방식이다.
 * 폐쇄망에서는 CLI가 원격 레지스트리에 접근할 수 없으므로 같은 구조로 직접 작성했다.
 *
 * variant: default(주요) / secondary / outline / ghost / destructive(위험)
 * size   : default / sm / icon
 */
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  // 공통: 가운데 정렬, 포커스 링(키보드 접근성), 비활성 스타일
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        outline: "border border-input bg-card hover:bg-muted",
        ghost: "hover:bg-muted",
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
      },
      size: {
        default: "h-9 px-4",
        sm: "h-8 px-3 text-xs",
        icon: "size-9",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, type = "button", ...props }: ButtonProps) {
  // type 기본값을 "button"으로 두어 폼 안에서 의도치 않은 제출을 막는다.
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
