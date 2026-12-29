import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { JinnHostBridge } from "@shared/hostBridge";
import type {
  HostCollaborationActorInput,
  HostCollaborationDeliveryItem,
  HostCollaborationSubject,
  HostTaskFlowOperation,
  HostTaskPlanInput,
} from "@jinn/host-sdk";
import type { TaskStartNowResult } from "@shared/taskIpc";
import type { ArtifactService } from "../domain/artifactService";
import type { GoalService } from "../domain/goalService";
import type { PartnerManager } from "../partners/partnerManager";
import { executeTaskPlan, getTaskRichDetail } from "../domain/taskPlanService";
import type { TaskService } from "../domain/taskService";
import { assertReworkLimit } from "../domain/taskService";
import { partnerSubjectOf } from "../partners/partnerSubjects";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import type { JinnRepositories } from "../storage/repositories";

/** The main Agent as a collaboration subject; the host derives it from the calling session. */
const AGENT_SUBJECT: HostCollaborationSubject = { kind: "agent", id: "main-agent", displayName: "主 Agent" };
const USER_SUBJECT: HostCollaborationSubject = { kind: "user", id: "owner", displayName: "Owner" };

export interface GoalsBridgeDeps {
  readonly workflow?: Pick<import("../workflow/flowCoordinator").WorkflowCoordinator, "reopenUpstream">;
  readonly goalService: GoalService;
  readonly taskService: TaskService | undefined;
  readonly artifactService?: ArtifactService;
  readonly repos: JinnRepositories;
  /** Collaboration verdicts read the review job's stored FULL answer from the manager archive;
   * arrange/reassign verify the REAL partner config (exists, enabled) and fingerprint it. */
  readonly partnerManager?: {
    readStoredFullAnswer(jobId: string): Promise<{ readonly text: string; readonly outputComplete: boolean } | null>;
    getPartner(partnerId: string): {
      readonly id: string;
      readonly name: string;
      readonly enabled: boolean;
      readonly runtime: string;
      readonly acpCommand?: string | null;
      readonly acpArgs?: readonly string[] | null;
      readonly cliPresetId?: string | null;
      readonly runtimeServerId?: string | null;
      readonly readOnlyWorkspace?: boolean;
    } | null;
  };
  readonly resolveThreadId: (sessionIdOrThreadId: string, sessionFile?: string | null) => string;
  /** Optional explicit immediate-execution door (`task_update action=start_now`). */
  readonly startTaskNow?: (taskId: string) => Promise<TaskStartNowResult>;
  /** The directories a conversation's runs may touch: its own, plus its goal's when it has one. */
  readonly authorizedWorkspacesOf: (threadId: string) => Promise<readonly string[]>;
  /** False when this built session is not allowed to read private goal/task context. */
  readonly canReadPromptContext?: (sessionId: string, sessionFile?: string | null) => boolean | undefined;
  readonly canUseOwnerTool?: (sessionId: string, toolName: string) => boolean;
}

/**
 * The goals facet the model sees. Which conversation a goal lives in is settled when the goal is
 * born and is moved from the page alone, and a tool never binds a directory its conversation is not
 * authorized for (Redline 1).
 */
export function goalsBridge(deps: GoalsBridgeDeps): JinnHostBridge["goals"] {
  const requireOwnerTool = (sessionId: string | undefined, toolName: string, message: string): void => {
    if (sessionId === undefined) return;
    if (!sessionId || !deps.canUseOwnerTool?.(sessionId, toolName)) {
      throw new Error(message);
    }
  };
  const artifacts = (sessionId?: string) => {
    if (!sessionId || !deps.canUseOwnerTool?.(sessionId, "artifact_list")) {
      throw new Error("当前会话无权读取个人产物，未查询。");
    }
    if (!deps.artifactService) throw new Error("产物服务尚未初始化，未查询。");
    return deps.artifactService;
  };
  return {
    list: async (sessionId) => {
      requireOwnerTool(sessionId, "goal_manage", "当前会话无权读取个人目标。");
      return deps.goalService.listGoals();
    },
    // Redline 1: Agent tool `goal_manage` must never self-authorize a new host workspacePath.
    upsert: async (goal, sessionId) => {
      requireOwnerTool(sessionId, "goal_manage", "当前会话无权修改个人目标。");
      // Which conversation a goal lives in is settled when it is born, and is moved from the page
      // alone (the service takes a thread on an existing goal as that move). From a tool the thread
      // says who is asking — for the workspace check below — and an update leaves the goal where it
      // is. Until 2026-12-13 an update made anywhere moved the goal to that conversation, and with it
      // the conversation its scheduled runs are held in.
      const { threadId, ...fields } = goal;
      const askingThreadId = threadId ? deps.resolveThreadId(threadId) : undefined;
      const existing = goal.id ? await deps.repos.getGoal(goal.id) : null;
      if(goal.id&&!existing)throw Error("指定目标不存在；没有创建新目标。请重新查询。");
      const requestedWs = goal.workspacePath?.trim();
      if (requestedWs) {
        const unchanged = existing?.workspacePath && canonicalizeToolPath(existing.workspacePath) === canonicalizeToolPath(requestedWs);
        if (!unchanged) {
          // The directory is opened to the goal's own conversation — its runs are held there — so it
          // is that conversation's directories the new one must be inside of, whichever conversation
          // asks. Until 2026-12-13 it was checked against the asking one, which could hand a goal's
          // conversation a directory that conversation was never given.
          const ownerThreadId = existing?.threadId ?? askingThreadId;
          const authorized = ownerThreadId ? await deps.authorizedWorkspacesOf(ownerThreadId) : [];
          if (!isPathInsideWorkspaces(requestedWs, authorized)) {
            throw new Error(
              "红线一已阻止 Agent 直接为目标绑定未授权的本地目录。请让用户在「目标与定时任务」页或对话输入栏手动选择授权目录；原目标未改动。",
            );
          }
        }
      }
      return deps.goalService.upsertGoal(existing ? fields : { ...fields, threadId: askingThreadId }, "agent");
    },
    recordProgress: async (goalId, input, sessionId) => {
      requireOwnerTool(sessionId, "goal_manage", "当前会话无权更新个人目标进度。");
      return deps.goalService.recordGoalProgress(goalId, input, "agent");
    },
    updateWorkingState: async (goalId, patch, sessionId) => {
      if (!sessionId) throw new Error("更新目标工作状态需要当前会话身份；未修改数据。");
      requireOwnerTool(sessionId, "goal_manage", "当前会话无权更新目标工作状态。");
      return deps.goalService.updateGoalWorkingState(goalId, patch);
    },
    remove: async (goalId, sessionId) => {
      requireOwnerTool(sessionId, "goal_manage", "当前会话无权删除个人目标。");
      return deps.goalService.deleteGoal(goalId);
    },
    getActiveContext: async (sessionId, sessionFile) => {
      // A delegated worker is attributed to the parent thread for events and approvals, but must not
      // inherit the parent's goal or tasks just because that mapping exists. No canUseOwnerTool
      // accessor means no judgment is possible — fail closed (GLM S2 review R-9), never fail open.
      const allowed = (name: string): boolean => deps.canUseOwnerTool?.(sessionId, name) === true;
      if (!allowed("goal_manage")) return null;
      const threadId = deps.resolveThreadId(sessionId, sessionFile);
      const thread = await deps.repos.getThread(threadId);
      if (!thread?.goalId) return null;
      const goal = await deps.repos.getGoal(thread.goalId);
      if (!goal) return null;
      const openTasks = deps.taskService && allowed("task_read")
        ? await deps.taskService.listTasks({ goalId: goal.id, openOnly: true, limit: 20 })
        : [];
      if (!allowed("inbox_list")) return { goal, openTasks };
      const linkedThreads = new Set([thread.id, ...openTasks.map((t) => t.threadId).filter(Boolean)]);
      const pendingInbox = (await deps.repos.listInbox("unread", 50).catch(() => []))
        .filter((item) => item.threadId && linkedThreads.has(item.threadId))
        .slice(0, 8)
        .map(({ id, title, status, threadId }) => ({ id, title, status, threadId }));
      return { goal, openTasks, ...(pendingInbox.length > 0 ? { pendingInbox } : {}) };
    },
    listTasks: async (filter, sessionId) => {
      requireOwnerTool(sessionId, "task_read", "当前会话无权读取任务列表。");
      return deps.taskService ? deps.taskService.listTasks(filter) : [];
    },
    listTasksPage: async (filter, sessionId) => {
      requireOwnerTool(sessionId, "task_read", "当前会话无权读取任务列表。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      return deps.taskService.listTasksPage(filter);
    },
    getTask: async (id, sessionId) => {
      requireOwnerTool(sessionId, "task_read", "当前会话无权读取任务详情。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      return deps.taskService.getTask(id);
    },
    getTaskRich: async (id, sessionId) => {
      requireOwnerTool(sessionId, "task_read", "当前会话无权读取任务详情。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      return getTaskRichDetail(deps.taskService, id);
    },
    planTasks: async (input: HostTaskPlanInput & { readonly threadId?: string | null }, sessionId?: string) => {
      requireOwnerTool(sessionId, "task_plan", "当前会话无权批量编排任务。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      const resolvedThreadId = input.threadId ? deps.resolveThreadId(input.threadId) : null;
      if (sessionId) {
        const directories = await deps.authorizedWorkspacesOf(deps.resolveThreadId(sessionId));
        for (const item of input.tasks) {
          if (item.executionCwd && !isPathInsideWorkspaces(item.executionCwd, directories)) {
            throw new Error("任务执行目录未获当前会话授权；整个编排未写入。");
          }
        }
      }
      return executeTaskPlan(
        {
          taskService: deps.taskService,
          goalService: deps.goalService,
          actor: AGENT_SUBJECT,
          ...(deps.partnerManager
            ? { partnerSubject: (id, role) => partnerSubjectOf(id, role, (pid) => deps.partnerManager?.getPartner(pid) ?? null) }
            : {}),
        },
        { ...input, threadId: resolvedThreadId },
      );
    },
    reorderTasks: async (orderedIds, sessionId) => {
      requireOwnerTool(sessionId, "task_plan", "当前会话无权调整任务顺位。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      return deps.taskService.reorderTasks(orderedIds);
    },
    ...(deps.startTaskNow ? {
      startTaskNow: async (taskId: string, sessionId?: string) => {
        requireOwnerTool(sessionId, "task_update", "当前会话无权立即启动任务。");
        return deps.startTaskNow!(taskId);
      },
    } : {}),
    completeTask: async (scope,id,note) => {
      if (!deps.canUseOwnerTool?.(scope.sessionId,"task_update")) throw new Error("当前会话无权完成主 Agent 任务。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      return deps.taskService.completeCurrentTask(id,deps.resolveThreadId(scope.sessionId),note);
    },
    upsertTask: async (task, sessionId) => {
      requireOwnerTool(sessionId, "task_update", "当前会话无权创建或更新任务。");
      if (!deps.taskService) throw new Error("任务服务尚未初始化。");
      if (sessionId && task.executionCwd &&
          !isPathInsideWorkspaces(task.executionCwd, await deps.authorizedWorkspacesOf(deps.resolveThreadId(sessionId)))) {
        throw new Error("任务执行目录未获当前会话授权；任务未改动。");
      }
      const resolvedThreadId = task.threadId ? deps.resolveThreadId(task.threadId) : task.threadId;
      const existing = task.id ? await deps.taskService.getTask(task.id) : null;
      if (task.id && !existing) throw new Error("指定任务不存在；没有创建新任务。请重新查询。");
      // Checkpoint updates do not silently move an idle task to another conversation.
      const threadId = existing && task.status !== "running" ? existing.threadId : resolvedThreadId;
      return deps.taskService.upsertTask({ ...task, threadId }, "agent");
    },
    removeTask: async (taskId, sessionId) => {
      requireOwnerTool(sessionId, "task_delete", "当前会话无权删除任务。");
      return deps.taskService ? deps.taskService.removeTask(taskId) : false;
    },
    // Dynamic stages + structured input refs (V2.1 §3.2/§4.2): gated on the session's REAL
    // task_plan grant (callers also need task_read to fetch flowVersion); the flow-version CAS and
    // every coordination guard live in the write transaction, and input refs carry the reference +
    // provenance only — content never does.
    ...(deps.taskService ? {
      taskFlow: {
        updateTaskFlowStages: async (input: {
          readonly taskId: string;
          readonly expectedFlowVersion: number;
          readonly operation: HostTaskFlowOperation;
        }, sessionId?: string) => {
          requireOwnerTool(sessionId, "task_plan", "当前会话无权调整任务阶段。");
          const result = await deps.taskService!.updateTaskFlowStages(input);
          return { flowVersion: result.flowVersion, stages: result.stages, wokeStageIds: result.wokeStages.map((stage) => stage.stageId) };
        },
        moveTaskToStage: async (input: {
          readonly taskId: string;
          readonly expectedFlowVersion: number;
          readonly toStepId: string;
        }, sessionId?: string) => {
          requireOwnerTool(sessionId, "task_plan", "当前会话无权挂接任务阶段。");
          const result = await deps.taskService!.moveTaskToStage(input);
          return { flowVersion: result.flowVersion, stages: result.stages, wokeStageIds: result.wokeStages.map((stage) => stage.stageId) };
        },
        updateTaskInputRefs: async (input: {
          readonly taskId: string;
          readonly expectedFlowVersion: number;
          readonly add?: readonly { readonly ref: string; readonly label?: string }[];
          readonly removeRefs?: readonly string[];
        }, sessionId?: string) => {
          requireOwnerTool(sessionId, "task_plan", "当前会话无权维护任务输入资料。");
          const originThreadId = sessionId ? deps.resolveThreadId(sessionId) : null;
          return deps.taskService!.updateTaskInputRefs({
            taskId: input.taskId,
            expectedFlowVersion: input.expectedFlowVersion,
            ...(input.add !== undefined ? { add: input.add } : {}),
            ...(input.removeRefs !== undefined ? { removeRefs: input.removeRefs } : {}),
            addedBy: "agent",
            originThreadId,
          });
        },
      },
    } : {}),
    listArtifacts: async (filter, sessionId) => artifacts(sessionId).list(filter),
    listArtifactsPage: async (filter, sessionId) => artifacts(sessionId).listPage(filter),
    getArtifact: async (artifactId, sessionId) => artifacts(sessionId).get(artifactId),

    // Collaboration (C06a): the whole arrange → execute → delivery → review → settle chain is
    // driven through the host's single-write services. Reads (card/history) are gated on task_read;
    // writes are gated on the session's REAL task_collaborate grant (callers also need task_read
    // to read revision); writes carry expectedRevision + operationId; applyVerdict reads the
    // review job's stored FULL answer from the manager archive — the model can never paste an
    // answer into the verdict.
    ...(deps.taskService && deps.partnerManager ? {
      collaboration: (() => {
        const requireCollabRead = (sessionId: string | undefined): void => {
          requireOwnerTool(sessionId, "task_read", "当前会话无权读取任务协作状态（task_read 未获授或已撤销）。");
        };
        const requireCollab = (sessionId: string | undefined): void => {
          requireOwnerTool(sessionId, "task_collaborate", "当前会话无权驱动任务协作（task_collaborate 未获授或已撤销）。");
        };
        const subject = (): HostCollaborationSubject => AGENT_SUBJECT;
        // Aliases must not bypass independent review: the ONE shared derivation fingerprints the
        // partner's non-secret source-of-work config (never a key), so two partners with the same
        // source identity cannot stand on opposite sides of one card — UI or Agent alike.
        const partnerSubject = (partnerId: string, role: string): HostCollaborationSubject =>
          partnerSubjectOf(partnerId, role, (id) => deps.partnerManager?.getPartner(id) ?? null);
        const toCard = (card: NonNullable<Awaited<ReturnType<NonNullable<typeof deps.taskService>["repoCard"]>>>): import("@jinn/host-sdk").HostCollaborationCard => ({
          taskId: card.taskId,
          revision: card.revision,
          definitionVersion: card.definitionVersion,
          phase: card.phase,
          startedEventId: card.startedEventId,
          hold: card.hold,
          holdReason: card.holdReason,
          activeJobId: card.activeJobId,
          deliveryEventId: card.deliveryEventId,
          verdictEventId: card.verdictEventId,
          roles: card.roles,
          criteria: card.criteria.items,
          createdAt: card.createdAt,
          updatedAt: card.updatedAt,
        });
        const baseOf = (base: HostCollaborationActorInput) => ({
          taskId: base.taskId,
          expectedRevision: base.expectedRevision,
          actor: subject(),
          operationId: base.operationId,
          requestDigest: base.requestDigest,
        });
        return {
          ...(deps.workflow ? {
            reopenUpstream: async (input: import("../workflow/flowCoordinator").WorkflowReopenRequest, sessionId?: string) => {
              requireCollab(sessionId);
              return deps.workflow!.reopenUpstream(input);
            },
          } : {}),
          card: async (taskId: string, sessionId?: string) => {
            requireCollabRead(sessionId);
            const card: Awaited<ReturnType<NonNullable<typeof deps.taskService>["repoCard"]>> | null = await deps.taskService!.repoCard(taskId);
            if (!card) return null;
            return toCard(card);
          },
          history: async (taskId: string, opts: { readonly cursor?: string | null; readonly limit?: number }, sessionId?: string) => {
            requireCollabRead(sessionId);
            return deps.taskService!.repoHistory(taskId, opts);
          },
          arrange: async (input: HostCollaborationActorInput & { executorPartnerId: string; reviewerPartnerId?: string; reviewerIsUser?: boolean; reviewFree?: boolean; criteria?: readonly { id: string; text: string }[] }, sessionId?: string) => {
            requireCollab(sessionId);
            if (input.reviewFree !== true && input.reviewerIsUser !== true && !input.reviewerPartnerId?.trim()) {
              throw new Error("安排协作需要验收者（伙伴 id、reviewerIsUser，或 reviewFree 免验收）；未改动。");
            }
            return toCard(await deps.taskService!.arrangeCollaboration({
              taskId: input.taskId,
              proposer: subject(),
              registeredBy: subject(),
              planner: null,
              executor: partnerSubject(input.executorPartnerId, "执行者"),
              reviewer: input.reviewFree === true
                ? null
                : input.reviewerIsUser === true
                  ? USER_SUBJECT
                  : partnerSubject(input.reviewerPartnerId ?? "", "验收者"),
              criteria: input.criteria !== undefined && input.criteria.length > 0
                ? { schemaVersion: 1 as const, items: input.criteria.map((item) => ({ id: item.id, text: item.text })) }
                : { schemaVersion: 1 as const, items: [{ id: "crit-1", text: "按任务验收标准核验交付" }] },
              operationId: input.operationId,
              requestDigest: input.requestDigest,
              payload: { schemaVersion: 1, fields: { note: "主 Agent 安排协作" } },
              ...(sessionId ? { callerThreadId: deps.resolveThreadId(sessionId) } : {}),
            }));
          },
          start: async (input: HostCollaborationActorInput & { authorizedBoundaries?: readonly string[]; reworkLimit?: number }, sessionId?: string) => {
            requireCollab(sessionId);
            // A NaN/negative ceiling would silently disable the rework circuit breaker.
            const reworkLimit = assertReworkLimit(input.reworkLimit);
            return await deps.taskService!.startCollaboration({
              ...baseOf(input),
              payload: { schemaVersion: 1, fields: { authorizedBoundaries: input.authorizedBoundaries ?? [], reworkLimit } },
            });
          },
          change: async (input: HostCollaborationActorInput & { criteria?: readonly { id: string; text: string }[]; title?: string; description?: string; boundaries?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            return await deps.taskService!.changeCollaborationDefinition({
              ...baseOf(input),
              payload: { schemaVersion: 1, fields: { note: "定义变更" } },
              ...(input.criteria !== undefined ? { criteria: { schemaVersion: 1 as const, items: input.criteria.map((item) => ({ id: item.id, text: item.text })) } } : {}),
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.description !== undefined ? { description: input.description } : {}),
              ...(input.boundaries !== undefined ? { boundaries: input.boundaries } : {}),
            });
          },
          delivery: async (input: HostCollaborationActorInput & { items: readonly HostCollaborationDeliveryItem[]; note?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            // 安全红线：文件交付的 absPath 必须落在当前会话授权目录内（resolveThreadExecution 的
            // workspaces），越权路径 fail-closed，零写入。相对路径按会话主目录解析后同样校验。
            const threadId = deps.resolveThreadId(sessionId ?? "");
            const workspaces = await deps.authorizedWorkspacesOf(threadId);
            const cwd = workspaces[0] ?? process.cwd();
            for (const item of input.items) {
              if (item.absPath === undefined) continue;
              const canonical = canonicalizeToolPath(item.absPath, cwd);
              if (!isPathInsideWorkspaces(canonical, workspaces, cwd)) {
                throw new Error(`交付文件 ${item.ref} 的路径越出本会话授权目录（${item.absPath}）；交付未登记，任务未改动。`);
              }
              const lexical = resolve(cwd, item.absPath);
              let rawStat;
              try {
                rawStat = lstatSync(lexical);
              } catch (error) {
                throw new Error(`交付文件 ${item.ref} 无法访问（${error instanceof Error ? error.message : String(error)}）；交付未登记，任务未改动。`);
              }
              if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
                throw new Error(`交付文件 ${item.ref} 仅允许普通文件，不接受符号链接或目录；交付未登记，任务未改动。`);
              }
              const real = realpathSync(lexical);
              if (!isPathInsideWorkspaces(real, workspaces, cwd)) {
                throw new Error(`交付文件 ${item.ref} 的真实路径越出本会话授权目录（${real}）；交付未登记，任务未改动。`);
              }
            }
            return deps.taskService!.recordCollaborationDelivery({
              taskId: input.taskId,
              expectedRevision: input.expectedRevision,
              actor: subject(),
              operationId: input.operationId,
              requestDigest: input.requestDigest,
              items: input.items,
              note: input.note,
            });
          },
          requestReview: async (base: HostCollaborationActorInput, sessionId?: string) => {
            requireCollab(sessionId);
            return await deps.taskService!.requestCollaborationReview({
              ...baseOf(base),
              payload: { schemaVersion: 1, fields: { note: "提交验收" } },
            });
          },
          applyVerdict: async (taskId: string, jobId: string, sessionId?: string) => {
            requireCollab(sessionId);
            const stored = await deps.partnerManager!.readStoredFullAnswer(jobId);
            if (stored === null) {
              return {
                outcome: { status: "invalid" as const, reason: `验收作业 ${jobId} 没有完整答复存档；结论不能采信。` },
                reworkUsed: 0, reworkLimit: null,
              };
            }
            const result = await deps.taskService!.applyCollaborationVerdict({
              taskId, jobId, answerText: stored.text, outputComplete: stored.outputComplete,
            });
            if ("reason" in result.outcome) {
              return { outcome: { status: "invalid" as const, reason: result.outcome.reason }, reworkUsed: 0, reworkLimit: null };
            }
            return {
              outcome: { status: result.outcome.status },
              reworkUsed: "reworkUsed" in result ? result.reworkUsed : 0,
              reworkLimit: "reworkLimit" in result ? result.reworkLimit : null,
            };
          },
          pause: async (input: HostCollaborationActorInput & { reason?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            return await deps.taskService!.pauseCollaboration({
              ...baseOf(input),
              payload: { schemaVersion: 1, fields: { note: "暂停" } },
              reason: input.reason,
            });
          },
          resume: async (base: HostCollaborationActorInput & { reason?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            const note = base.reason?.trim() || "恢复";
            return await deps.taskService!.resumeCollaboration({
              ...baseOf(base),
              payload: { schemaVersion: 1, fields: { note } },
            });
          },
          reassign: async (input: HostCollaborationActorInput & { executorPartnerId?: string; reviewerPartnerId?: string; reviewerIsUser?: boolean; reviewFree?: boolean; reason?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            const executor = input.executorPartnerId !== undefined ? partnerSubject(input.executorPartnerId, "执行者") : undefined;
            const reviewerGiven = input.reviewFree !== undefined || input.reviewerIsUser !== undefined || input.reviewerPartnerId !== undefined;
            const reviewer: HostCollaborationSubject | null | undefined = !reviewerGiven
              ? undefined
              : input.reviewFree === true
                ? null
                : input.reviewerIsUser === true
                  ? USER_SUBJECT
                  : partnerSubject(input.reviewerPartnerId ?? "", "验收者");
            const note = input.reason?.trim() || "改派";
            return await deps.taskService!.reassignCollaboration({
              ...baseOf(input),
              payload: { schemaVersion: 1, fields: { note } },
              ...(executor !== undefined ? { executor } : {}),
              ...(reviewer !== undefined ? { reviewer } : {}),
            });
          },
          reopen: async (base: HostCollaborationActorInput & { reason?: string }, sessionId?: string) => {
            requireCollab(sessionId);
            const note = base.reason?.trim() || "重开协作";
            return await deps.taskService!.reopenCollaboration({
              ...baseOf(base),
              taskActor: "agent",
              payload: { schemaVersion: 1, fields: { note } },
            });
          },
          settle: async (input: HostCollaborationActorInput & { completedNote: string; expectedFlowVersion?: number }, sessionId?: string) => {
            requireCollab(sessionId);
            return { task: (await deps.taskService!.settleCollaboration({
              ...baseOf(input),
              payload: { schemaVersion: 1, fields: { note: "结算" } },
              completedNote: input.completedNote,
              ...(input.expectedFlowVersion !== undefined ? { expectedFlowVersion: input.expectedFlowVersion } : {}),
            })).task };
          },
        };
      })(),
    } : {}),
  };
}
