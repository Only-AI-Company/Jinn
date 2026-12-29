import type { ModelSelection } from "./domain";

export interface SideChatTurn {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface SideChatCard {
  readonly id: string;
  readonly quote: string;
  readonly contextSnippet?: string;
  readonly turns: readonly SideChatTurn[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SideChatAskInput {
  readonly threadId: string;
  readonly cardId?: string;
  readonly quote: string;
  readonly contextSnippet?: string;
  readonly question: string;
  readonly model?: ModelSelection;
}

export interface SideChatApi {
  count(threadId: string): Promise<number>;
  list(threadId: string): Promise<readonly SideChatCard[]>;
  ask(input: SideChatAskInput): Promise<SideChatCard>;
  removeCard(threadId: string, cardId: string): Promise<readonly SideChatCard[]>;
  clear(threadId: string): Promise<void>;
}
