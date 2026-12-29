---
name: hindsight
description: When enabled and authorized, use semantic memory for past episodes, changes over time and cross-session synthesis.
---

# Hindsight 语义记忆使用准则

`@jinn/pi-ext-hindsight` 默认整体关闭，自动召回与自动写入也各自默认关闭，都由本人在「设置 → 插件」里打开。下面几条只在本扩展已启用、且当前会话拿到了这些工具时适用。

- **工具只到主 Agent 手里**：伙伴（worker）的会话拿不到这六个工具（含 `hindsight_curate`），也不会自动读写记忆。
- **工具回「扩展处于关闭状态」**：说明本人还没启用，照实转告，不要另找办法去读写记忆。
- **启用后的去向**：自动召回会把提问正文发到配置的服务地址，自动写入会把对话文本发到那里。地址、模型与 Key 由本人配置，Key 只存系统钥匙串，不要替本人改这些。

## 分工

1. **先读自动召回，再用 `hindsight_recall`**：开了自动召回时，对话开始前已放入当前范围内的心智模型与相关记忆；要查更细的历史事实再调用 `hindsight_recall`（结果已按最低相关度与当前会话作用域严格过滤）。`hindsight_recall` / `hindsight_reflect` / `hindsight_retain` 都会强制校验当前会话作用域（绑定目标为 `goal:<id>` + 项目 + `global`，绑定项目为 `project:<hash>` + `global`，其余为 `global`），不会跨目标或跨项目越权读取。当用户问“前几天聊的那个方案 / 忘了批啥”这类无具体关键词的模糊问题时，语义向量单独召回容易偏题，应配合 `thread_inspect(recentDays=14)` 扫近期时间线与待审批，再按命中结果中的 `thread:<id>` 钻取原对话全文。
2. **只有需要跨记忆推理时才用 `hindsight_reflect`**：它要走多步综合推理，慢且耗 token，不要拿它代替召回。
3. **开启后台自动写入时，常规对话会自动沉淀；确认规则/偏好请走 `memory_record`，长篇总结走 `memory_note_write`**：`hindsight_retain` *(deferred — 先经 `tool_search` 激活)* 用于在未开自动写入时手动留存情景，或补充非本轮自动捕获的特定历史情景/外部经验摘要，不是用户规则的权威存储（不要拿它替代 `memory_record`、`knowledge_import` 或 `asset_add`）。使用时给出自洽的 `content` 与清晰的 `documentId`；未传 `tags` 时默认写入当前会话作用域（而非盲打 `global`），发送前会自动执行凭据脱敏。自动写入由设置中的开关独立控制（不依赖手动工具是否直出），开着时按轮次、按字段判定：先剥离外部不可信块，保留本人的安全原话；若本轮或会话接触过外部材料，默认「仅本人对话」模式下不写入助手回复，仅在本人授权「含授权工作摘要」模式时才以带推断/未验证标记的工作摘要写入。待同步队列会在达到批量阈值、空闲约 2 分钟、会话退出或手动点「立即同步」时提交。
4. **遗忘用 `hindsight_forget`，并如实转述结果**：
   - 它删的是指定 `documentId` 的原文，并请记忆库里全部心智模型刷新；刷新由服务在后台执行。
   - `ok: true` 也只是「刷新已提交」：完成之前旧摘要可能仍含相关内容，要这样说。
   - `ok: false` 表示原文已删、但心智模型刷新未完成：照实告诉本人哪一步没完成，按结果里给的补救办法处理（「刷新心智模型」或 `hindsight_mental_models` 的 `action=refresh`），不必再次调用 `hindsight_forget`。
   - 当本人在本地记忆页更正/撤回规则或通过 `memory_retract` 撤回规则时，若 Hindsight 已启用，会自动清理待同步队列并异步触发对应规则的失效/更正同步，减少新旧规则冲突。本人要求忘掉的这一轮，不要反过来把它记住。
5. **单条纠错、软失效与权威升级用 `hindsight_curate`**：
   - 支持四个动作：`edit`（修改正文/时间/实体/`factType`，纯日期或实体修改也合法）、`invalidate`（软退役，排除出召回与归并）、`revert`（恢复为 `valid`）、`upgrade_authority`（两步升级：先将旧单元 `invalidated`，再以新文档异步 `retain`；若第二步失败会用独立超时尝试回滚 `valid`）。
   - **权限与安全边界**：不再信任模型自传 `actorAuthority`，调用方权威等级完全由宿主只读 `getTurnTrust` 决定（`invalidate` 看 `isExplicitRetract`，其余动作看 `isExplicit`，缺失或异常一律回落 `inferred`）。目标记忆必须位于当前会话允许的作用域内；`edit` 传入的 `text`、`reason`、`entities` 均先经凭据脱敏。
   - **M-1（出身归属，不倒转 SSOT）**：`hindsight_curate` **严禁**修改或失效本地出身文档（`documentId` 以 `local-memory-sync-` 开头或含 `source:local_memory_sync` 标签），本地规则与显式记忆必须走本地记忆工具/UI 修改，避免本地与 Hindsight 状态漂移；归并派生的 `observation` 也不可直接 PATCH。
   - **M-2（`tags` 单一权威判定面）**：权威等级仅从 `tags` 派生（`authority:explicit_user` / `authority:user` / `source:user` / `source:steer` 视为 `user` 级并受防覆盖保护），禁止读取 `metadata.authority` 作为第二判定源；`upgrade_authority` 的 `newTags` 会拒绝跨作用域标签，并过滤掉 `source:*` / `authority:*` / `origin:*` 前缀标签，防止伪造出身或双权威标签。
6. **本人问服务连没连上**：请其在「设置 → 插件」里点「测试连接」。它是只读的：不创建记忆库，也不修改任何内容。
7. **与 `MEMORY.md` 清晰分工（不双向同步）**：`MEMORY.md` 独占核心硬规则、稳定偏好与简明事实；Hindsight 独占大规模跨会话情景、实体关系、时间演化与语义检索。两者不建双向数据同步，避免重复记录与冲突覆盖；仅在本地撤回或更正规则时向 Hindsight 发送单向失效清理通知。`hindsight_recall` 会返回每条结果的 `id=` 与 `doc=`，便于需要时直接传给 `hindsight_curate` 或 `hindsight_forget`。

## 证据与规则优先级
当前用户明确要求及最新已确认规则优先于历史资料、旧目标、历史经验、模型推断和语义召回。搜索命中或高相关度不等于规则生效；历史资料与当前事实冲突时核对原始来源及时间，不擅自覆盖用户明确的长期目标。

## 领域边界
Hindsight 是 **Memory（记忆）的语义联想层**：负责跨会话情景回忆、心智模型反思，以及开启自动写入后的后台情景沉淀。确认的用户硬规则/偏好归本地 `MEMORY.md`，长篇个人经验总结归主题笔记，外部手册/书/原始文件归 Knowledge，用户与 Agent 共同拥有或产出的真实可用资源与成果归 Assets，任务/运行的只读交付文件回执归执行交付产物（Artifacts）。跨源检索不改变写入归属；记忆只留经验与引用，不复制实时状态或另建账本。
