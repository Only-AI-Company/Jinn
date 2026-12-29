import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { QueuedDraftsTray } from "@/pages/chat/QueuedDraftsTray";

vi.mock("@/store/useAppStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/store/useAppStore")>();
  const base = actual.useAppStore.getState();
  const mockState = {
    ...base,
    queuedDraftsByThread: {
      "thr-queue-layout": [
        {
          id: "q-1",
          text: "先核对配置再动手",
          resources: [],
          references: [],
          createdAt: "2026-12-28T05:50:00.000Z",
        },
      ],
    },
  };
  const useAppStore = Object.assign(
    <T,>(selector: (state: typeof mockState) => T): T => selector(mockState),
    actual.useAppStore,
    { getState: () => mockState, getInitialState: () => mockState },
  );
  return { ...actual, useAppStore };
});

import { ChatComposer } from "@/pages/chat/ChatComposer";

describe("ChatComposer queued-drafts tray placement", () => {
  it("renders the queued-drafts tray outside and above the composer input card, never inside it", () => {
    const markup = renderToStaticMarkup(
      createElement(ChatComposer, {
        threadId: "thr-queue-layout",
        partnerId: "boss",
        workspacePaths: [],
        isStreaming: true,
        textareaRef: createRef<HTMLTextAreaElement>(),
        onSend: () => undefined,
        onOpenResource: () => undefined,
      }),
    );

    const trayStart = markup.indexOf('data-testid="queued-drafts-tray"');
    const trayEnd = markup.indexOf("</section>", trayStart);
    const inputCardStart = markup.indexOf('data-testid="composer-input-card"');

    expect(trayStart).toBeGreaterThan(-1);
    expect(trayEnd).toBeGreaterThan(trayStart);
    expect(inputCardStart).toBeGreaterThan(trayEnd);
    expect(markup).toContain("等待发送 · 1");
    expect(markup).toContain("先核对配置再动手");
    expect(markup).toContain("编辑第 1 条等待消息");
    expect(markup).toContain("立即发送第 1 条等待消息");
  });

  it("renders nothing for the tray when no drafts are queued", () => {
    const markup = renderToStaticMarkup(
      createElement(QueuedDraftsTray, {
        items: [],
        dispatching: false,
        onEdit: () => undefined,
        onSendNow: () => undefined,
      }),
    );

    expect(markup).toBe("");
  });
});
