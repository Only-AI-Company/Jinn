import { beforeEach, describe, expect, it, vi } from "vitest";

// The slice is pure navigation state; no bridge call is ever involved.
vi.mock("@/lib/bridge", () => ({ getJinnApi: () => null }));

const { useAppStore } = await import("@/store/useAppStore");
const back = (): void => {
  const s = useAppStore.getState();
  s.setPage(s.pageBeforeSettings);
};

beforeEach(() => {
  useAppStore.setState({ page: "chat", settingsTab: "models", pageBeforeSettings: "chat" });
});

describe("设置导航契约：进入时记住来源，返回回到来源，中途换页不覆盖来源", () => {
  it("从对话进设置：来源是对话，返回回到对话", () => {
    useAppStore.getState().openSettingsTab("backup");
    const s = useAppStore.getState();
    expect(s.page).toBe("settings");
    expect(s.settingsTab).toBe("backup");
    expect(s.pageBeforeSettings).toBe("chat");
    back();
    expect(useAppStore.getState().page).toBe("chat");
  });

  it("从收件箱进设置：来源换成收件箱，不再是对话", () => {
    const s = useAppStore.getState();
    s.setPage("inbox");
    s.openSettingsTab("models");
    expect(useAppStore.getState().pageBeforeSettings).toBe("inbox");
    back();
    expect(useAppStore.getState().page).toBe("inbox");
  });

  it("在设置里换分区、重复点设置入口：来源保持第一次进入时的页面", () => {
    const s = useAppStore.getState();
    s.setPage("memory");
    s.openSettingsTab("models");
    s.setSettingsTab("plugins");
    s.setPage("settings");
    s.openSettingsTab("backup");
    expect(useAppStore.getState().pageBeforeSettings).toBe("memory");
    back();
    expect(useAppStore.getState().page).toBe("memory");
  });

  it("每次页面或分区切换推进导航纪元，供迟到的异步结果丢弃自己", () => {
    const s = useAppStore.getState();
    const before = s.navEpoch;
    s.setPage("inbox");
    const afterPage = useAppStore.getState().navEpoch;
    expect(afterPage).toBe(before + 1);
    s.openSettingsTab("models");
    expect(useAppStore.getState().navEpoch).toBe(afterPage + 1);
    s.setSettingsTab("mcp");
    expect(useAppStore.getState().navEpoch).toBe(afterPage + 2);
  });

  it("离开设置跳去别的页面后，再进设置记住的是新来源", () => {
    const s = useAppStore.getState();
    s.setPage("goals");
    s.openSettingsTab("mcp");
    s.setPage("partners");
    expect(useAppStore.getState().pageBeforeSettings).toBe("goals");
    s.openSettingsTab("browser");
    expect(useAppStore.getState().pageBeforeSettings).toBe("partners");
    back();
    expect(useAppStore.getState().page).toBe("partners");
  });

  it("首次进入前默认来源是对话，任何入口写的是同一个字段", () => {
    useAppStore.getState().openSettingsTab("appearance");
    back();
    expect(useAppStore.getState().page).toBe("chat");
  });
});
