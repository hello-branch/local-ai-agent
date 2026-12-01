/**
 * 메인 페이지 (/)
 * =============================================================================
 * 서버 컴포넌트는 화면 뼈대만 렌더링하고, 상호작용은 클라이언트 컴포넌트(ChatView)가 담당한다.
 */
import { ChatView } from "@/components/chat/chat-view";

export default function HomePage() {
  return <ChatView />;
}
