/**
 * 예제 코드 – 주문 금액 계산 (코드 모드 시연용)
 * =============================================================================
 * "calculateTotal 함수를 찾아서 설명해 줘" 같은 질문으로
 * search_code → read_file 흐름을 확인하는 데 쓴다.
 */

/** 주문 항목 */
export interface OrderItem {
  /** 상품명 */
  name: string;
  /** 단가(원) */
  unitPrice: number;
  /** 수량 */
  quantity: number;
}

/** 부가가치세율 10% */
const VAT_RATE = 0.1;

/**
 * 주문 총액 계산
 * - 항목별 (단가 × 수량)을 더한 뒤
 * - 할인율(0~1)을 적용하고
 * - 부가가치세를 더해 원 단위로 반올림한다.
 */
export function calculateTotal(items: OrderItem[], discountRate = 0): number {
  if (discountRate < 0 || discountRate > 1) {
    throw new Error("할인율은 0과 1 사이여야 합니다.");
  }
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const discounted = subtotal * (1 - discountRate);
  return Math.round(discounted * (1 + VAT_RATE));
}
