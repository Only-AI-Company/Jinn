import {
  BROWSER_INTENT_FIELD,
  BROWSER_INTENT_FIELD_DESCRIPTION,
  BROWSER_INTENT_NOTE,
  BROWSER_INTENTS,
  BROWSER_MCP_PREFIX,
  needsBrowserIntent,
  readableSize,
  TOOL_TEXT_BUDGET_BYTES,
} from "@jinn/host-sdk";
import { DISABLED_MCP_TOOLS, type JsonRpcMessage } from "./playwrightMcpBackend";

/**
 * The browser tools as the boss is given them.
 *
 * The tools are Playwright's; what they say about themselves to the boss is the host's. Playwright
 * knows nothing of the person's approval, so every tool that can change something is published here
 * with the field that says what the call is going to do (`intent`), and the field is taken back out
 * before the call reaches Playwright, which would not know what to do with it.
 *
 * Playwright names its tools `browser_click`; Pi shows them to the boss as `mcp__browser__browser_click`,
 * and every name in the host SDK is Pi's. The list arrives here in Playwright's names.
 */

interface JsonSchemaObject {
  readonly type?: string;
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly [key: string]: unknown;
}

interface McpTool {
  readonly name?: string;
  readonly description?: string;
  readonly inputSchema?: JsonSchemaObject;
}

/** A navigation is reading by itself; the boss may still say that the address itself does something. */
const OPTIONAL_INTENT_TOOL = "mcp__browser__browser_navigate";

/**
 * Concise Chinese descriptions for every Playwright MCP tool exposed to the boss.
 * Keeps tool schemas readable, accurate to Jinn's embedded browser, and smaller on every request.
 */
const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  browser_navigate:
    "在当前标签页打开指定网址（宿主会按站点规则自动路由到对应浏览器身份）。默认是读取；如果打开这个网址本身会触发外发、删除或授权，请声明对应 intent。",
  browser_navigate_back: "返回当前标签页的上一页。",
  browser_snapshot:
    `读取当前页面的无障碍结构树（含元素引用如 e12），比截图更省、更准。大页面可传 target（只读子树）或 depth（限制层数）；超过 ${readableSize(TOOL_TEXT_BUDGET_BYTES)} 会自动落盘并只返回开头。`,
  browser_find: "在当前页面结构树里按文字（text）或正则（regex）查找元素及引用，比读整棵树省得多。",
  browser_click: "点击页面元素（用 snapshot/find 拿到的 target 引用）。",
  browser_type: "向输入框输入文字（submit: true 会在输入后按回车；slowly: true 逐字输入）。",
  browser_fill_form: "一次填写多个表单字段（文本框、复选框、单选、下拉、滑块）。",
  browser_select_option: "在下拉框中选择一项或多项（values）。",
  browser_press_key: "发送键盘按键（如 Enter、Escape、Meta+k、Meta+a、Backspace）。",
  browser_hover: "把鼠标悬停在页面元素上，展开悬浮菜单或提示。",
  browser_drag: "把一个元素（startTarget）拖放到另一个元素（endTarget）上。",
  browser_evaluate: "在页面或指定元素上执行 JavaScript 函数（优先用结构工具，读复杂状态或特殊操作时再用；只返回需要的摘要）。",
  browser_take_screenshot:
    "截取当前页面画面（默认只截当前视口并保存到输出目录）。常规操作优先用 browser_snapshot；遇到视觉/画布内容再截图。超过 1.5MB 不会内联，可改用 type: \"jpeg\"、fullPage: false 或传 target。",
  browser_pdf_save: "把当前页面保存为 PDF 文件（写入输出目录）。",
  browser_tabs: "查看、新建、切换或关闭当前身份下的标签页（action: list / new / select / close）。",
  browser_wait_for:
    "等待文字出现（text）、消失（textGone）或等待指定秒数（time，最多 30 秒）。普通操作后宿主已自动等待约 500ms 稳定，只在慢异步加载时才需主动等待。",
  browser_console_messages: "读取页面控制台日志（默认 info 级别；排查报错可用 level: \"error\"）。",
  browser_resize: "调整页面视口宽高（不要把高度设超过 1600，大页面请滚动查看）。",
  browser_mouse_wheel: "滚动鼠标滚轮（deltaX / deltaY，单位像素）。",
  browser_mouse_click_xy: "按视口坐标（x, y）点击鼠标，只在无障碍树里找不到元素时配合截图使用。",
  browser_mouse_drag_xy: "按视口坐标从 (startX, startY) 拖动鼠标到 (endX, endY)。",
  browser_mouse_down: "在当前鼠标位置按下鼠标键。",
  browser_mouse_up: "在当前鼠标位置松开鼠标键。",
  browser_file_upload: "向页面文件选择器上传本地文件（paths 为绝对路径数组；不传 paths 则取消选择）。提交文件前会先请用户批准。",
  browser_drop: "把本地文件（paths）或文本/链接数据（data）拖放到指定元素上。交出文件或数据前会先请用户批准。",
  browser_handle_dialog: "处理页面弹出的浏览器对话框（alert / confirm / prompt）。点确认（accept: true）会先请用户批准，取消不会。",
};

/**
 * What a parameter means, in the boss's language and in fewer words. A parameter neither table names
 * keeps Playwright's own wording.
 */
const COMMON_PARAMETERS: Readonly<Record<string, string>> = {
  element: "这个元素是什么：给人看的一句话。",
  target: "目标元素：结构树里的引用（如 e12），或能唯一定位它的选择器。",
};

const PARAM_DESCRIPTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  browser_drag: {
    startTarget: "拖动起点元素的引用或选择器。",
    endTarget: "拖动终点元素的引用或选择器。",
    startElement: "起点元素是什么：给人看的一句话。",
    endElement: "终点元素是什么：给人看的一句话。",
  },
  browser_type: { text: "要输入的文字。", submit: "true：输入后按回车提交。", slowly: "true：逐字输入（页面靠按键事件触发时用）；默认一次填入。" },
  browser_find: {
    text: "要搜的文字（不分大小写的子串匹配）。text 与 regex 二选一。",
    regex: "正则表达式，默认区分大小写；写成 \"/error/i\" 可加标志。text 与 regex 二选一。",
    maxResults: "最多返回几条匹配。",
    filename: "存成文件而不是直接返回。",
  },
  browser_press_key: { key: "按键名或字符，如 Enter、Escape、ArrowDown、Meta+a。" },
  browser_navigate: { url: "要打开的网址。" },
  browser_take_screenshot: {
    type: "图片格式，默认 png；要更小的文件用 jpeg。",
    filename: "保存的文件名；不传则存进输出目录。",
    fullPage: "true：截整个可滚动的页面（会很大）；默认只截当前可见区域。",
    scale: "\"css\"：按页面像素（小，默认）；\"device\"：按设备像素（大）。",
  },
  browser_snapshot: {
    target: "只读这个元素的子树：引用（如 e12）或选择器。",
    filename: "把结构树存成文件而不是直接返回。",
    depth: "限制树的层数。",
    boxes: "是否带每个元素的位置 [x, y, 宽, 高]。",
  },
  browser_evaluate: { function: "页面里执行的函数：() => { ... }；给了 target 时是 (element) => { ... }。", filename: "把结果存成文件而不是直接返回。" },
  browser_console_messages: {
    level: "最低级别，默认 info。",
    filename: "把日志存成文件而不是直接返回。",
    all: "true：本页自打开以来的全部日志；默认只看上次导航之后。",
  },
  browser_wait_for: { time: "等待的秒数，最多 30。", text: "等这段文字出现。", textGone: "等这段文字消失。" },
  browser_tabs: {
    action: "list 列出；new 新建（可带 url）；select 切换；close 关闭。",
    index: "要切换或关闭的标签页序号；关闭时不填即当前页。",
    url: "新标签页要打开的网址。",
  },
  browser_resize: { width: "视口宽度（像素）。", height: "视口高度（像素），不要超过 1600。" },
  browser_mouse_wheel: { deltaX: "横向滚动像素数。", deltaY: "纵向滚动像素数。" },
  browser_pdf_save: { filename: "保存的文件名；不传则存进输出目录。" },
  browser_file_upload: { paths: "要上传的文件的绝对路径；不传表示取消选择。" },
  browser_handle_dialog: { accept: "true：点确定；false：点取消。", promptText: "prompt 对话框里要填的文字。" },
  browser_select_option: { values: "要选中的选项文字或值，可多个。" },
  browser_fill_form: { fields: "要填的字段列表：每项含 target、name、type、value。" },
};

function describeParameters(rawName: string, properties: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!properties) return properties;
  const own = PARAM_DESCRIPTIONS[rawName] ?? {};
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    // Strip unsupported Playwright option that never works against an attached CDP profile.
    if (key === "isolatedContext") {
      changed = true;
      continue;
    }
    const description = own[key] ?? COMMON_PARAMETERS[key];
    if (description) {
      changed = true;
      next[key] = { ...(value as JsonSchemaObject), description };
    } else {
      next[key] = value;
    }
  }
  return changed ? next : properties;
}

const INTENT_SCHEMA: JsonSchemaObject = {
  type: "string",
  enum: [...BROWSER_INTENTS],
  description: BROWSER_INTENT_FIELD_DESCRIPTION,
};

/** What Pi calls a tool Playwright named `name`, or null for a name that is not one of the browser tools. */
function piNameOf(name: string): string | null {
  return /^browser_[a-z0-9_]+$/u.test(name) ? `${BROWSER_MCP_PREFIX}${name}` : null;
}

function shapeTool(tool: McpTool): McpTool {
  const rawName = tool.name ?? "";
  const name = piNameOf(rawName);
  if (name === null) return tool;
  const baseDescription = TOOL_DESCRIPTIONS[rawName] ?? tool.description ?? "";
  const optional = name === OPTIONAL_INTENT_TOOL;
  const schema: JsonSchemaObject =
    tool.inputSchema?.type === "object" ? tool.inputSchema : { type: "object", properties: {} };
  const described = describeParameters(rawName, schema.properties);
  if (!optional && !needsBrowserIntent(name)) {
    return baseDescription === tool.description && described === schema.properties
      ? tool
      : { ...tool, description: baseDescription, inputSchema: { ...schema, properties: described } };
  }
  const description = optional ? baseDescription : `${baseDescription}\n${BROWSER_INTENT_NOTE}`;
  return {
    ...tool,
    description,
    inputSchema: {
      ...schema,
      properties: { [BROWSER_INTENT_FIELD]: INTENT_SCHEMA, ...described },
      ...(!optional ? { required: [BROWSER_INTENT_FIELD, ...(schema.required ?? [])] } : {}),
    },
  };
}

/** `tools/list` as the boss sees it: what the host will not run is gone, and the tools that can change something say how. */
export function presentPlaywrightTools(reply: JsonRpcMessage): JsonRpcMessage {
  const result = reply.result as { readonly tools?: readonly McpTool[] } | undefined;
  if (!result || !Array.isArray(result.tools)) return reply;
  return {
    ...reply,
    result: {
      ...result,
      tools: result.tools.filter((tool) => tool?.name && !DISABLED_MCP_TOOLS.has(tool.name)).map(shapeTool),
    },
  };
}

/** The call's arguments for Playwright: the boss's intent is for the host, not for the page. */
export function argumentsForPlaywright(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { [BROWSER_INTENT_FIELD]: _declared, isolatedContext: _isolated, ...forPlaywright } = args;
  return forPlaywright;
}
