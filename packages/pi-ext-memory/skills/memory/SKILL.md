---
name: jinn-memory
description: Manage long-term memory (`MEMORY.md`), topic notes (`~/.jinn/memory/*.md`), reusable skills (`~/.jinn/skills/`), long-running Goals, and Cron Rhythms.
---

# Memory, Skills, Goals & Rhythms (`@jinn/pi-ext-memory`)

> **Tool Activation Note**: High-frequency tools (`memory_search`, `memory_record`, `knowledge_list`, `knowledge_read`, `goal_manage`, `task_read`, `task_update`, `rhythm_manage`) are directly available. Lower-frequency tools marked *(deferred)* below require calling **`tool_search`** first to activate before invocation.

## Long-Term Memory
- **`memory_read`** *(deferred — activate via `tool_search`)*: Read `MEMORY.md` AND the indexed `[entryId]` list of all active entries. Always call `memory_read` first before calling `memory_retract` or passing `supersedesId`.
- **`memory_search`** *(direct)*: Full-text search; scope=knowledge covers `MEMORY.md`, topic notes and registered original knowledge documents; scope=all also covers skills, history, Inbox, Goals, Tasks and Artifacts.
- **`memory_record`** *(direct)*: Record ONE concise fact/rule/preference/workflow/contact into `MEMORY.md` (recommended ≤ 240 chars, hard cap 1000 chars). Interactive owner turns apply immediately with version history & one-click undo; non-interactive triggers queue as candidates.
- **`memory_retract`** *(deferred — activate via `tool_search`)*: Retract an outdated/wrong entry by `entryId` with a clear `reason`.
- **`memory_candidates_list`** & **`memory_consolidate`** *(deferred — activate via `tool_search`)*: Inspect or promote repeated candidates.

## Original Knowledge Documents
- **`knowledge_list`** *(direct)*: Enumerate ALL registered files (Markdown, text, configs like `.yaml`/`.json`/`.stoverride`, code, PDF, Office `.docx`/`.xlsx`/`.pptx`, and registered binaries) across owner-configured knowledge roots, reporting `format`, `parseStatus` (`indexed`/`on_demand`/`unsupported`), completeness, and `nextOffset`. System auto-discovers and FTS5-indexes files — no manual `README.md` index maintenance required.
- **`knowledge_read`** *(direct)*: Read a matching `file:` ref in bounded pages (auto-parsing text/config/code/PDF/Office) until `nextOffset` is null; pass `revision` with subsequent offsets. Unsupported binaries stay registered and locatable by path/filename.
- **`knowledge_write` / `knowledge_import` / `knowledge_archive`** *(deferred — activate via `tool_search`)*: Create/update text/config docs (with optimistic `expectedRevision`), safely import any file with SHA-256 verification, or archive docs reversibly into `<root>/.archive/`.

## Topic Notes & Skills
- **`memory_note_list` / `memory_note_read` / `memory_note_write` / `memory_note_delete`** *(deferred — activate via `tool_search`)*: Store detailed domain references under `~/.jinn/memory/<topic>.md` so `MEMORY.md` stays concise.
- **Archive**: Entries moved out of `MEMORY.md` are kept in `~/.jinn/memory/.archive.md` and rebuilt on every save. Read it with the `read` tool; it is not a topic note, and a note may not have a name that starts with a dot.
- **`skill_save`** *(deferred — activate via `tool_search`)*: Save reusable workflows as `~/.jinn/skills/<name>/SKILL.md` (takes effect on the next user turn after reload).

## Goals, Tasks, Rhythms & Diagnostics
- **`goal_manage`** *(direct)*: List, create, patch, or delete long-running Goals (note: binding a new local `workspacePath` requires user confirmation in the UI).
- **`task_read`** *(direct)*: Read tasks (`list`, `get` with deps/schedule/collab) and live collaboration cards/history (`card`, `history`).
- **`task_update`** *(direct)*: Single-task writes — `upsert`, `start_now`, and `complete(id, completionNote)`.
- **`task_plan` / `task_collaborate` / `task_delete`** *(deferred — activate via `tool_search`)*: Atomic multi-step/stage/DAG planning and stage/ref edits (`task_plan`), partner collaboration relay (`task_collaborate`), and permanent task deletion (`task_delete`).
- **`rhythm_manage`** *(direct)*: Pure time triggers (Ticks) — recurring `5-field` cron or one-shot `runOnce`+`runAt` bound to `targetRef` (`task:<id>` / `goal:<id>`), decoupled from work content.
- **`thread_inspect`** *(deferred — activate via `tool_search`)*: Read-only diagnostic inspection of a thread or scheduled rhythm's history, exact `messageRef` full-text reader, or `recentDays` timeline digest (recent conversations + short plan/decision excerpts + pending approvals + open tasks) when `threadId` is unknown.
- **`artifact_list`** *(deferred — activate via `tool_search`)*: List generated artifacts (files, reports, outputs) associated with threads or goals.

## 模糊回忆与未闭环方案检索策略（两阶段漏斗）
当用户模糊回想“前几天聊的那个方案 / 忘了批准或执行的某件事”且缺少精确关键词时，不要只靠单次关键词搜索硬猜：
1. **先扫轻目录定位**：激活并调用 `thread_inspect(recentDays=14)` 获取最近对话时间线（标题、首句、方案/结论线索）及全部待审批、未完成任务；若用户提供了模糊主题词，并行调用 `memory_search(scope="all")`（及已启用的语义记忆召回）。
2. **锁定后再无损读全文**：若候选唯一，直接调用 `thread_inspect(threadId=..., query=...)` 并用 `messageRef` 分页读出完整原始方案（涉及交付物时再查 `artifact_list`）；若存在 2–4 个可能候选，先简明列出时间与要点请用户指认，不要臆造。

## 证据与规则优先级
当前用户明确要求及最新已确认规则优先于历史资料、旧目标、历史经验、模型推断和语义召回。搜索命中或高相关度不等于规则生效；历史资料与当前事实冲突时核对原始来源及时间，不擅自覆盖用户明确的长期目标。

## 记忆与专题笔记（Note）规则
1. **优先级**：当前用户指令 > `AGENTS.md` / `MEMORY.md`（硬规矩）> 专题笔记（`~/.jinn/memory/<topic>.md`）> 历史召回（可供参考，不覆盖更高优先级的规则）。
2. **信息归属**：本地记忆保存已确认的规则、偏好与简明事实，专题笔记保存长期可查阅的结论。其他已授权的记忆来源可以补充历史情景与经验，不把同一条规则复制成多份独立事实。
3. **笔记按需读写**：涉及长期专题时先用 `memory_note_list`（或读目录 `index`）再按需读取对应专题笔记；只有用户明确要求沉淀成笔记，或定期复盘时，才加载 `note-maintain` Skill 修改专题笔记。
4. **避免重复搬运，按需保留指针与摘要**：已有外部权威来源的内容，优先记录可访问的位置和必要的关键结论/口径，不要整篇复制正文副本；具体是只留链接、留简短摘要还是提示可能失效，由模型结合稳定性与后续使用成本自行判断。拿不准是否值得写进文档时，先保留来源，不假定其他服务已自动记录。

## 三大核心域与清晰边界（先定归属再写入）
1. **Memory（记忆 — Agent 的脑子与运行沉淀）**：关于用户的背景、偏好、硬规则（`MEMORY.md`，`memory_record`），运行中沉淀的长篇经验与专题笔记（`~/.jinn/memory/<topic>.md`，`memory_note_*`），以及跨会话语义联想（启用语义引擎时按意思召回，开启自动写入后后台沉淀）。不存外部原件副本，不当资源台账。
2. **Knowledge（知识库 — 书、说明书与外界原始文档）**：用户挂载知识目录里的真实原件（手册、PDF、Office、配置、代码、外部参考资料），走 `knowledge_*`（原件保留、按字节无损导入、校验与可逆归档）。不是 Agent 随手记偏好或经验总结的笔记本。
3. **Assets（资产 — 用户与 Agent 共同拥有、依赖或产出的真实可用资源/成果台账）**：项目、仓库、网站、域名、应用、设备、关键配置、服务、渠道及其位置与关联关系，走 `asset_*`（只登记定位指针与简短摘要，不存长篇正文）。
4. **执行与交付记录**：Goal 存长期目标与边界，Task 存待执行工作与进度，Rhythm 存纯时间触发器，Artifact（`artifact_list`）存单次任务/运行的只读交付文件回执（不等同于长期资产；成为正式长期成果时再登记为 Asset），Skill 存可复用方法，业务应用存客户、商机、联系及回款。跨源检索（`memory_search`）只是宽口发现手段，不改变写入归属。
