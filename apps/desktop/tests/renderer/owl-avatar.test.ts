import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  OWL_AVATARS,
  OwlAvatar,
  OwlAvatarPicker,
  resolveOwlAvatarId,
} from "@/components/domains/OwlAvatar";

describe("OwlAvatar 头像目录与选择器", () => {
  it("不再保留内置默认映射，未知或旧头像 ID 解析为 null", () => {
    expect(resolveOwlAvatarId(undefined)).toBeNull();
    expect(resolveOwlAvatarId(null)).toBeNull();
    expect(resolveOwlAvatarId("")).toBeNull();
    expect(resolveOwlAvatarId("boss")).toBeNull();
    expect(resolveOwlAvatarId("crown")).toBeNull();
    expect(resolveOwlAvatarId("visor")).toBeNull();
    expect(resolveOwlAvatarId("glasses")).toBeNull();
  });

  it("头像元数据只包含 id 与 src，不包含 label 名称字段", () => {
    for (const option of OWL_AVATARS) {
      expect(Object.keys(option).sort()).toEqual(["id", "src"]);
    }
  });

  it("未配置或旧头像 ID 时安全渲染中性占位符", () => {
    const markup = renderToStaticMarkup(createElement(OwlAvatar, { avatar: "crown", size: "md" }));
    expect(markup).toContain("<svg");
    expect(markup).not.toContain("<img");
  });

  it("选择器不展示名称文本与 title 提示，且已加载的头像都能正常解析", () => {
    expect(OWL_AVATARS).toHaveLength(13);
    for (const option of OWL_AVATARS) {
      expect(resolveOwlAvatarId(option.id)).toBe(option.id);
    }

    const markup = renderToStaticMarkup(createElement(OwlAvatarPicker, { value: "01-strategist", onChange: vi.fn() }));
    const buttons = markup.match(/<button[\s\S]*?<\/button>/gu) ?? [];
    expect(buttons).toHaveLength(OWL_AVATARS.length);
    for (const button of buttons) {
      expect(button).toContain("<img");
      expect(button).not.toContain("title=");
      const text = button.replace(/<[^>]+>/gu, "").trim();
      expect(text).toBe("");
    }
    expect(markup).toContain('aria-pressed="true"');
  });
});
