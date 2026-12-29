import type { SideChatAskInput } from "@shared/sideChat";
import type { SideChatService } from "../pi/sideChatService";
import type { TrustedIpcHandle } from "./trustedHandle";

export function registerSideChatIpcHandlers(service: SideChatService, handle: TrustedIpcHandle): void {
  handle("jinn:sideChat:count", (_event, threadId: string) => service.count(threadId));
  handle("jinn:sideChat:list", (_event, threadId: string) => service.list(threadId));
  handle("jinn:sideChat:ask", (_event, input: SideChatAskInput) => service.ask(input));
  handle("jinn:sideChat:removeCard", (_event, threadId: string, cardId: string) =>
    service.removeCard(threadId, cardId),
  );
  handle("jinn:sideChat:clear", (_event, threadId: string) => service.clear(threadId));
}
