/**
 * What a tool is called for a person where the tool did not give a name of its own. The words are
 * the page's and the main process's alike: a notification is written in the main process, and until
 * 2026-12-14 it named a tool as its call spelled it (`bash`, `mcp__browser__browser_click`).
 * All extension tools (built-in packages, optional plugins, local extensions, MCP servers) say
 * their `label` through Pi's `defineTool`, and are called by that where it is known.
 */
/**
 * Fallback labels for Pi 1.8.0's built-in core tools only.
 * All extension tools (built-in packages, optional plugins, local extensions, MCP servers)
 * self-describe their `label` via Pi's `defineTool` and are hydrated dynamically via
 * `setDynamicToolLabels()` from `settings.listToolMetadata()`.
 */
const CORE_TOOL_LABEL: Readonly<Record<string, string>> = {
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "运行命令",
  grep: "搜索代码",
  find: "查找文件",
  ls: "列出目录",
  tool_search: "检索扩展工具",
  codemode: "脚本编排工具",
};

/**
 * The built-in browser's tools, as Playwright names them. They come from an MCP server and say
 * nothing of themselves in the person's language; what a person reads is what the tool does.
 */
const BROWSER_TOOL_LABELS: Readonly<Record<string, string>> = {
  browser_click: "点击页面",
  browser_mouse_click_xy: "点击页面",
  browser_mouse_down: "按下鼠标",
  browser_mouse_up: "松开鼠标",
  browser_mouse_drag_xy: "拖动鼠标",
  browser_mouse_move_xy: "移动鼠标",
  browser_mouse_wheel: "滚动页面",
  browser_drag: "拖动页面元素",
  browser_drop: "把文件放到页面上",
  browser_type: "输入文字",
  browser_fill_form: "填写表单",
  browser_press_key: "按键",
  browser_select_option: "选择下拉选项",
  browser_evaluate: "运行页面脚本",
  browser_file_upload: "上传文件",
  browser_handle_dialog: "回应页面的提问",
  browser_snapshot: "读取页面",
  browser_hover: "悬停",
  browser_find: "在页面里找",
  browser_console_messages: "读页面日志",
  browser_network_requests: "读网络请求记录",
  browser_network_request: "发出网络请求",
  browser_wait_for: "等待",
  browser_take_screenshot: "截取页面画面",
  browser_pdf_save: "存为 PDF",
  browser_tabs: "查看与切换标签页",
  browser_navigate: "打开网页",
  browser_navigate_back: "后退",
  browser_navigate_forward: "前进",
  browser_reload: "刷新",
  browser_close: "关闭页面",
  browser_emulate_media: "模拟显示方式",
  browser_resize: "调整页面大小",
};

export function staticToolLabel(toolName: string): string {
  const own = CORE_TOOL_LABEL[toolName];
  if (own) return own;
  if (toolName.startsWith("mcp__browser__browser_")) {
    return BROWSER_TOOL_LABELS[toolName.slice("mcp__browser__".length)] ?? "浏览器操作";
  }
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      return `MCP · ${rest.slice(0, sep)} / ${rest.slice(sep + 2)}`;
    }
  }
  return toolName;
}
