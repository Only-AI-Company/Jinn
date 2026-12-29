import { contextBridge, ipcRenderer } from "electron";
import type { ChatStreamEvent } from "@shared/chatStream";
import type { PartnerJobProgressSnapshot } from "@shared/partnerProgress";
import type { AppNotice, BrowserLiveState, Domain, JinnDesktopApi, TerminalEvent } from "@shared/ipc";
import type { ProviderOAuthSessionState } from "@shared/providers";
import type { TaskListFilter } from "@shared/taskIpc";
import { exposeProviderIcons } from "./providerIcons";

const api: JinnDesktopApi = {
  onAppNotice: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, notice: AppNotice): void => listener(notice);
    ipcRenderer.on("jinn:app:notice", handler);
    return () => {
      ipcRenderer.removeListener("jinn:app:notice", handler);
    };
  },
  onDomainChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, domain: Domain): void => listener(domain);
    ipcRenderer.on("jinn:domain:changed", handler);
    return () => {
      ipcRenderer.removeListener("jinn:domain:changed", handler);
    };
  },
  onFocusResource: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, target: { readonly ref: string; readonly page?: string }): void => listener(target);
    ipcRenderer.on("jinn:navigate:focus", handler);
    return () => {
      ipcRenderer.removeListener("jinn:navigate:focus", handler);
    };
  },
  room:(id,input)=>ipcRenderer.invoke("jinn:room",id,input),
  onRoomChanged:listener=>{
    const handler=(_event:Electron.IpcRendererEvent,event:{id:string;seq:number})=>listener(event);
    ipcRenderer.on("jinn:room:changed",handler);
    return ()=>{ipcRenderer.removeListener("jinn:room:changed",handler)};
  },
  chat: {
    listThreads: () => ipcRenderer.invoke("jinn:chat:listThreads"),
    loadMessages: (threadId) => ipcRenderer.invoke("jinn:chat:loadMessages", threadId),
    createThread: (input) => ipcRenderer.invoke("jinn:chat:createThread", input),
    updateThread: (threadId, patch) => ipcRenderer.invoke("jinn:chat:updateThread", threadId, patch),
    deleteThread: (threadId) => ipcRenderer.invoke("jinn:chat:deleteThread", threadId),
    stageAttachment: (input) => ipcRenderer.invoke("jinn:chat:stageAttachment", input),
    sendMessage: (input) => ipcRenderer.invoke("jinn:chat:sendMessage", input),
    readResource: (attachmentId) => ipcRenderer.invoke("jinn:chat:readResource", attachmentId),
    readImageResource: (attachmentId) => ipcRenderer.invoke("jinn:chat:readImageResource", attachmentId),
    openResource: (attachmentId) => ipcRenderer.invoke("jinn:chat:openResource", attachmentId),
    revealResource: (attachmentId) => ipcRenderer.invoke("jinn:chat:revealResource", attachmentId),
    stop: (threadId) => ipcRenderer.invoke("jinn:chat:stop", threadId),
    getContextSummary: (threadId) => ipcRenderer.invoke("jinn:chat:getContextSummary", threadId),
    onExternalMessageAccepted: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, threadId: string): void => listener(threadId);
      ipcRenderer.on("jinn:bridge:messageAccepted", handler);
      return () => { ipcRenderer.removeListener("jinn:bridge:messageAccepted", handler); };
    },
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: ChatStreamEvent): void => {
        listener(payload);
      };
      ipcRenderer.on("jinn:chat:event", handler);
      return () => {
        ipcRenderer.removeListener("jinn:chat:event", handler);
      };
    },
  },
  assets: {
    types: () => ipcRenderer.invoke("jinn:assets:types"),
    listTypeDefinitions: () => ipcRenderer.invoke("jinn:assets:listTypeDefinitions"),
    registerType: input => ipcRenderer.invoke("jinn:assets:registerType", input),
    mergeTypes: input => ipcRenderer.invoke("jinn:assets:mergeTypes", input),
    discover: input => ipcRenderer.invoke("jinn:assets:discover", input),
    schema: type => ipcRenderer.invoke("jinn:assets:schema", type),
    defineField: input => ipcRenderer.invoke("jinn:assets:defineField", input),
    patch: input => ipcRenderer.invoke("jinn:assets:patch", input),
    patchCandidate: input => ipcRenderer.invoke("jinn:assets:patchCandidate", input),
    search: input => ipcRenderer.invoke("jinn:assets:search", input),
    get: (typeOrId, id) => ipcRenderer.invoke("jinn:assets:get", typeOrId, id),
    getById: id => ipcRenderer.invoke("jinn:assets:getById", id),
    getByKey: key => ipcRenderer.invoke("jinn:assets:getByKey", key),
    add: input => ipcRenderer.invoke("jinn:assets:add", input),
    update: input => ipcRenderer.invoke("jinn:assets:update", input),
    remove: input => ipcRenderer.invoke("jinn:assets:remove", input),
    link: input => ipcRenderer.invoke("jinn:assets:link", input),
    unlink: input => ipcRenderer.invoke("jinn:assets:unlink", input),
    listLinks: assetId => ipcRenderer.invoke("jinn:assets:listLinks", assetId),
  },
  resources: {
    resolve: (refs, context) => ipcRenderer.invoke("jinn:resources:resolve", refs, context),
    preview: (ref, context) => ipcRenderer.invoke("jinn:resources:preview", ref, context),
    open: (ref, context) => ipcRenderer.invoke("jinn:resources:open", ref, context),
    reveal: (ref, context) => ipcRenderer.invoke("jinn:resources:reveal", ref, context),
    listTasks: () => ipcRenderer.invoke("jinn:resources:listTasks"),
    listArtifacts: () => ipcRenderer.invoke("jinn:resources:listArtifacts"),
    pageArtifacts: (filter) => ipcRenderer.invoke("jinn:resources:pageArtifacts", filter),
    taskDetail: (taskId) => ipcRenderer.invoke("jinn:resources:taskDetail", taskId),
    artifactDetail: (artifactId, context) => ipcRenderer.invoke("jinn:resources:artifactDetail", artifactId, context),
    updateArtifactStatus: (artifactId, status) => ipcRenderer.invoke("jinn:resources:updateArtifactStatus", artifactId, status),
    listDir: (dirPath, options) => ipcRenderer.invoke("jinn:resources:listDir", dirPath, options),
  },
  workspaces: {
    list: () => ipcRenderer.invoke("jinn:workspaces:list"),
    save: (input) => ipcRenderer.invoke("jinn:workspaces:save", input),
    remove: (id) => ipcRenderer.invoke("jinn:workspaces:remove", id),
    touchRecent: (path) => ipcRenderer.invoke("jinn:workspaces:touchRecent", path),
  },
  apps: {
    list: () => ipcRenderer.invoke("jinn:apps:list"),
    launch: (id) => ipcRenderer.invoke("jinn:apps:launch", id),
    stop: (id) => ipcRenderer.invoke("jinn:apps:stop", id),
    restart: (id) => ipcRenderer.invoke("jinn:apps:restart", id),
    setAutoStart: (id, enabled) => ipcRenderer.invoke("jinn:apps:setAutoStart", id, enabled),
    uninstall: (id, options) => ipcRenderer.invoke("jinn:apps:uninstall", id, options),
    getLogs: (id) => ipcRenderer.invoke("jinn:apps:getLogs", id),
    openAppsDir: () => ipcRenderer.invoke("jinn:apps:openAppsDir"),
    openAppDir: (id) => ipcRenderer.invoke("jinn:apps:openAppDir", id),
  },
  sideChat: {
    count: (threadId) => ipcRenderer.invoke("jinn:sideChat:count", threadId),
    list: (threadId) => ipcRenderer.invoke("jinn:sideChat:list", threadId),
    ask: (input) => ipcRenderer.invoke("jinn:sideChat:ask", input),
    removeCard: (threadId, cardId) => ipcRenderer.invoke("jinn:sideChat:removeCard", threadId, cardId),
    clear: (threadId) => ipcRenderer.invoke("jinn:sideChat:clear", threadId),
  },
  notifications: {
    page: (limit, offset) => ipcRenderer.invoke("jinn:notifications:page", limit, offset),
    dismiss: (id) => ipcRenderer.invoke("jinn:notifications:dismiss", id),
    dismissAll: () => ipcRenderer.invoke("jinn:notifications:dismiss-all"),
    restore: (ids) => ipcRenderer.invoke("jinn:notifications:restore", ids),
    threadsUnread: (kinds) => ipcRenderer.invoke("jinn:notifications:threads-unread", kinds),
    markSeen: (threadId, kinds) => ipcRenderer.invoke("jinn:notifications:mark-seen", threadId, kinds),
    onChanged: (listener) => {
      const handler = (): void => listener();
      ipcRenderer.on("jinn:notifications:changed", handler);
      return () => {
        ipcRenderer.removeListener("jinn:notifications:changed", handler);
      };
    },
  },
  proposals: {
    listOpen: () => ipcRenderer.invoke("jinn:proposals:list-open"),
    listByThread: (threadId) => ipcRenderer.invoke("jinn:proposals:list", threadId),
    decide: (id, decision, note) => ipcRenderer.invoke("jinn:proposals:decide", id, decision, note),
    onChanged: (listener) => {
      const handler = (): void => listener();
      ipcRenderer.on("jinn:proposals:changed", handler);
      return () => {
        ipcRenderer.removeListener("jinn:proposals:changed", handler);
      };
    },
  },
  browser: {
    listProfiles: () => ipcRenderer.invoke("jinn:browser:listProfiles"),
    getIdentitySnapshot: () => ipcRenderer.invoke("jinn:browser:getIdentitySnapshot"),
    upsertProfile: (input) => ipcRenderer.invoke("jinn:browser:upsertProfile", input),
    setDefaultProfile: (profileId) => ipcRenderer.invoke("jinn:browser:setDefaultProfile", profileId),
    deleteProfile: (profileId) => ipcRenderer.invoke("jinn:browser:deleteProfile", profileId),
    upsertSite: (input) => ipcRenderer.invoke("jinn:browser:upsertSite", input),
    deleteSite: (siteId) => ipcRenderer.invoke("jinn:browser:deleteSite", siteId),
    reorderProfiles: (orderedProfileIds) => ipcRenderer.invoke("jinn:browser:reorderProfiles", orderedProfileIds),
    setSiteRoutingEnabled: (siteId, enabled) => ipcRenderer.invoke("jinn:browser:setSiteRoutingEnabled", siteId, enabled),
    listAlwaysAskRules: () => ipcRenderer.invoke("jinn:browser:listAlwaysAskRules"),
    addAlwaysAskRule: (rule) => ipcRenderer.invoke("jinn:browser:addAlwaysAskRule", rule),
    removeAlwaysAskRule: (rule) => ipcRenderer.invoke("jinn:browser:removeAlwaysAskRule", rule),
    listMandates: (threadId) => ipcRenderer.invoke("jinn:browser:listMandates", threadId),
    revokeMandate: (threadId, site, scopeId, profileId) => ipcRenderer.invoke("jinn:browser:revokeMandate", threadId, site, scopeId, profileId),
    pickChromeDirectory: () => ipcRenderer.invoke("jinn:browser:pickChromeDirectory"),
    syncFromChrome: (options) => ipcRenderer.invoke("jinn:browser:syncFromChrome", options),
    openTab: (tabId, profileId, url, threadId): Promise<void> => ipcRenderer.invoke("jinn:browser:openTab", tabId, profileId, url, threadId),
    closeTab: (tabId) => ipcRenderer.invoke("jinn:browser:closeTab", tabId),
    setActiveTab: (tabId) => ipcRenderer.invoke("jinn:browser:setActiveTab", tabId),
    getLiveState: () => ipcRenderer.invoke("jinn:browser:getLiveState"),
    getPreview: (profileId, tabId) => ipcRenderer.invoke("jinn:browser:getPreview", profileId, tabId),
    sendManualInput: (profileId, tabId, input) => ipcRenderer.invoke("jinn:browser:sendManualInput", profileId, tabId, input),
    setViewport: (tabId, bounds, profileId) =>
      ipcRenderer.invoke("jinn:browser:setViewport", tabId, bounds, profileId),
    goBack: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:goBack", tabIdOrProfileId),
    goForward: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:goForward", tabIdOrProfileId),
    reload: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:reload", tabIdOrProfileId),
    stopLoading: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:stopLoading", tabIdOrProfileId),
    openDevTools: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:openDevTools", tabIdOrProfileId),
    openExternal: (url) => ipcRenderer.invoke("jinn:browser:openExternal", url),
    loginIdentity: (profileId, url) => ipcRenderer.invoke("jinn:browser:loginIdentity", profileId, url),
    takeOver: (tabIdOrProfileId, reason) => ipcRenderer.invoke("jinn:browser:takeOver", tabIdOrProfileId, reason),
    handBack: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:handBack", tabIdOrProfileId),
    popOut: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:popOut", tabIdOrProfileId),
    dock: (tabIdOrProfileId) => ipcRenderer.invoke("jinn:browser:dock", tabIdOrProfileId),
    declineHandoff: (threadId) => ipcRenderer.invoke("jinn:browser:declineHandoff", threadId),
    clearSession: (profileId) => ipcRenderer.invoke("jinn:browser:clearSession", profileId),
    completeHandoff: (profileId) => ipcRenderer.invoke("jinn:browser:completeHandoff", profileId),
    openArtifact: (path) => ipcRenderer.invoke("jinn:browser:openArtifact", path),
    revealArtifact: (path) => ipcRenderer.invoke("jinn:browser:revealArtifact", path),
    setOverlayActive: (active) => ipcRenderer.invoke("jinn:browser:setOverlayActive", active),
    onState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: BrowserLiveState): void => {
        listener(payload);
      };
      ipcRenderer.on("jinn:browser:state", handler);
      return () => {
        ipcRenderer.removeListener("jinn:browser:state", handler);
      };
    },
  },
  terminal: {
    create: (input) => ipcRenderer.invoke("jinn:terminal:create", input),
    list: () => ipcRenderer.invoke("jinn:terminal:list"),
    write: (sessionId, data) => ipcRenderer.invoke("jinn:terminal:write", sessionId, data),
    resize: (sessionId, cols, rows) => ipcRenderer.invoke("jinn:terminal:resize", sessionId, cols, rows),
    close: (sessionId) => ipcRenderer.invoke("jinn:terminal:close", sessionId),
    getSnapshot: (sessionId) => ipcRenderer.invoke("jinn:terminal:getSnapshot", sessionId),
    getCleanTail: (sessionId, maxLines) => ipcRenderer.invoke("jinn:terminal:getCleanTail", sessionId, maxLines),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: TerminalEvent): void => {
        listener(payload);
      };
      ipcRenderer.on("jinn:terminal:event", handler);
      return () => {
        ipcRenderer.removeListener("jinn:terminal:event", handler);
      };
    },
  },
  providers: {
    list: () => ipcRenderer.invoke("jinn:providers:list"),
    detail: (providerId) => ipcRenderer.invoke("jinn:providers:detail", providerId),
    create: (input) => ipcRenderer.invoke("jinn:providers:create", input),
    update: (providerId, patch) => ipcRenderer.invoke("jinn:providers:update", providerId, patch),
    delete: (providerId) => ipcRenderer.invoke("jinn:providers:delete", providerId),
    setKey: (providerId, apiKey) => ipcRenderer.invoke("jinn:providers:setKey", providerId, apiKey),
    clearKey: (providerId) => ipcRenderer.invoke("jinn:providers:clearKey", providerId),
    listEnabled: () => ipcRenderer.invoke("jinn:providers:listEnabled"),
    enableModel: (ref) => ipcRenderer.invoke("jinn:providers:enableModel", ref),
    disableModel: (ref) => ipcRenderer.invoke("jinn:providers:disableModel", ref),
    setProviderEnabled: (providerId, enabled) => ipcRenderer.invoke("jinn:providers:setProviderEnabled", providerId, enabled),
    addModel: (providerId, input) => ipcRenderer.invoke("jinn:providers:addModel", providerId, input),
    deleteModel: (providerId, modelId) => ipcRenderer.invoke("jinn:providers:deleteModel", providerId, modelId),
    setModelAcceptsImage: (providerId, modelId, acceptsImage) =>
      ipcRenderer.invoke("jinn:providers:setModelAcceptsImage", providerId, modelId, acceptsImage),
    refreshModels: (providerId) => ipcRenderer.invoke("jinn:providers:refreshModels", providerId),
    test: (providerId) => ipcRenderer.invoke("jinn:providers:test", providerId),
    startOAuth: (providerId) => ipcRenderer.invoke("jinn:providers:startOAuth", providerId),
    submitOAuthPrompt: (sessionId, promptId, value) =>
      ipcRenderer.invoke("jinn:providers:submitOAuthPrompt", sessionId, promptId, value),
    cancelOAuth: (providerId) => ipcRenderer.invoke("jinn:providers:cancelOAuth", providerId),
    getOAuthState: (providerId) => ipcRenderer.invoke("jinn:providers:getOAuthState", providerId),
    logout: (providerId) => ipcRenderer.invoke("jinn:providers:logout", providerId),
    openOAuthUrl: (url) => ipcRenderer.invoke("jinn:providers:openOAuthUrl", url),
    onOAuthState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: ProviderOAuthSessionState): void => {
        listener(payload);
      };
      ipcRenderer.on("jinn:providers:oauthState", handler);
      return () => {
        ipcRenderer.removeListener("jinn:providers:oauthState", handler);
      };
    },
    vaultStatus: () => ipcRenderer.invoke("jinn:providers:vaultStatus"),
    retryVaultUnlock: () => ipcRenderer.invoke("jinn:providers:retryVaultUnlock"),
  },
  inbox: {
    list: (status) => ipcRenderer.invoke("jinn:inbox:list", status),
    page: (query) => ipcRenderer.invoke("jinn:inbox:page", query),
    countByStatus: (query) => ipcRenderer.invoke("jinn:inbox:countByStatus", query),
    listByThread: (threadId) => ipcRenderer.invoke("jinn:inbox:listByThread", threadId),
    readItem: (itemId) => ipcRenderer.invoke("jinn:inbox:readItem", itemId),
    capture: (input) => ipcRenderer.invoke("jinn:inbox:capture", input),
    updateStatus: (itemId, status, threadId) => ipcRenderer.invoke("jinn:inbox:updateStatus", itemId, status, threadId),
    convertToTask: (input) => ipcRenderer.invoke("jinn:inbox:convertToTask", input),
    deleteItem: (itemId) => ipcRenderer.invoke("jinn:inbox:deleteItem", itemId),
    listSources: () => ipcRenderer.invoke("jinn:inbox:listSources"),
    setSourceSchedule: (sourceId, input) => ipcRenderer.invoke("jinn:inbox:setSourceSchedule", sourceId, input),
    clearSourceSchedule: (sourceId) => ipcRenderer.invoke("jinn:inbox:clearSourceSchedule", sourceId),
    syncSource: (sourceId, options) => ipcRenderer.invoke("jinn:inbox:syncSource", sourceId, options),
    connectSource: (sourceId, options) => ipcRenderer.invoke("jinn:inbox:connectSource", sourceId, options),
    disconnectSource: (sourceId, accountKey) => ipcRenderer.invoke("jinn:inbox:disconnectSource", sourceId, accountKey),
  },
  goals: {
    listGoals: () => ipcRenderer.invoke("jinn:goals:listGoals"),
    // A Goal id asks for that Goal's tasks; a filter (or nothing) asks across all of them.
    listTasks: (input?: string | TaskListFilter) =>
      typeof input === "string"
        ? ipcRenderer.invoke("jinn:goals:listTasks", input)
        : ipcRenderer.invoke("jinn:tasks:list", input),
    pageTasks: (filter) => ipcRenderer.invoke("jinn:tasks:page", filter),
    taskCollaboration: (taskId) => ipcRenderer.invoke("jinn:tasks:collaboration", taskId),
    taskCollaborationHistory: (taskId, query) => ipcRenderer.invoke("jinn:tasks:collaborationHistory", taskId, query ?? {}),
    pauseTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:pauseCollaboration", taskId, input),
    resumeTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:resumeCollaboration", taskId, input),
    resolveTaskCollaborationReconcile: (taskId, input) =>
      ipcRenderer.invoke("jinn:tasks:resolveCollaborationReconcile", taskId, input),
    listResourceLeases: () => ipcRenderer.invoke("jinn:tasks:listResourceLeases"),
    resolveResourceLease: (leaseToken, decision) =>
      ipcRenderer.invoke("jinn:tasks:resolveResourceLease", leaseToken, decision),
    applyUserTaskVerdict: (taskId, input) => ipcRenderer.invoke("jinn:tasks:applyUserVerdict", taskId, input),
    arrangeTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:arrangeCollaboration", taskId, input),
    startTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:startCollaboration", taskId, input),
    changeTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:changeCollaboration", taskId, input),
    reassignTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:reassignCollaboration", taskId, input),
    settleTaskCollaboration: (taskId, input) => ipcRenderer.invoke("jinn:tasks:settleCollaboration", taskId, input),
    updateTaskFlowStages: (input) => ipcRenderer.invoke("jinn:tasks:updateFlowStages", input),
    moveTaskToStage: (input) => ipcRenderer.invoke("jinn:tasks:moveToStage", input),
    updateTaskInputRefs: (taskId, input) => ipcRenderer.invoke("jinn:tasks:updateInputRefs", taskId, input),
    getTaskWorkbenchDetail: (taskId) => ipcRenderer.invoke("jinn:tasks:workbenchDetail", taskId),
    listPartnerLiveStates: () => ipcRenderer.invoke("jinn:tasks:partnerLiveStates"),
    reorderTasks: (orderedIds) => ipcRenderer.invoke("jinn:tasks:reorder", orderedIds),
    moveTaskToTop: (taskId) => ipcRenderer.invoke("jinn:tasks:moveToTop", taskId),
    setTaskDependencies: (taskId, dependsOnTaskIds) => ipcRenderer.invoke("jinn:tasks:setDependencies", taskId, dependsOnTaskIds),
    startTaskNow: (taskId) => ipcRenderer.invoke("jinn:tasks:startNow", taskId),
    setTaskSchedule: (taskId, input) => ipcRenderer.invoke("jinn:tasks:setSchedule", taskId, input),
    clearTaskSchedule: (taskId) => ipcRenderer.invoke("jinn:tasks:clearSchedule", taskId),
    getTaskDeleteImpact: (taskId) => ipcRenderer.invoke("jinn:tasks:deleteImpact", taskId),
    upsertTask: (input) => ipcRenderer.invoke("jinn:tasks:upsert", input),
    removeTask: (taskId, options) => ipcRenderer.invoke("jinn:tasks:remove", taskId, options),
    listArtifacts: (goalId) => ipcRenderer.invoke("jinn:goals:listArtifacts", goalId),
    upsertGoal: (goal) => ipcRenderer.invoke("jinn:goals:upsertGoal", goal),
    recordGoalProgress: (goalId, input) => ipcRenderer.invoke("jinn:goals:recordGoalProgress", goalId, input),
    deleteGoal: (goalId) => ipcRenderer.invoke("jinn:goals:deleteGoal", goalId),
    listRhythms: () => ipcRenderer.invoke("jinn:goals:listRhythms"),
    upsertRhythm: (rhythm) => ipcRenderer.invoke("jinn:goals:upsertRhythm", rhythm),
    deleteRhythm: (rhythmId) => ipcRenderer.invoke("jinn:goals:deleteRhythm", rhythmId),
    toggleRhythm: (rhythmId, enabled) => ipcRenderer.invoke("jinn:goals:toggleRhythm", rhythmId, enabled),
    startRhythmNow: (rhythmId) => ipcRenderer.invoke("jinn:goals:startRhythmNow", rhythmId),
    triggerRhythmNow: (rhythmId) => ipcRenderer.invoke("jinn:goals:triggerRhythmNow", rhythmId),
    listRunningRhythms: () => ipcRenderer.invoke("jinn:goals:listRunningRhythms"),
    cancelRhythm: (rhythmId) => ipcRenderer.invoke("jinn:goals:cancelRhythm", rhythmId),
  },
  partners: {
    list: () => ipcRenderer.invoke("jinn:partners:list"),
    listRuntimes: () => ipcRenderer.invoke("jinn:partners:listRuntimes"),
    setupRuntime: (runtimeId, values) => ipcRenderer.invoke("jinn:partners:setupRuntime", runtimeId, values),
    discoverAgents: () => ipcRenderer.invoke("jinn:partners:discoverAgents"),
    readPrompt: (partnerId) => ipcRenderer.invoke("jinn:partners:readPrompt", partnerId),
    upsert: (config, promptMarkdown) => ipcRenderer.invoke("jinn:partners:upsert", config, promptMarkdown),
    decidePersonaProposal: (input) => ipcRenderer.invoke("jinn:partners:decidePersonaProposal", input),
    remove: (partnerId) => ipcRenderer.invoke("jinn:partners:remove", partnerId),
    listJobs: (parentThreadId) => ipcRenderer.invoke("jinn:partners:listJobs", parentThreadId),
    listArtifacts: (jobId) => ipcRenderer.invoke("jinn:partners:listArtifacts", jobId),
    cancelJob: (jobId) => ipcRenderer.invoke("jinn:partners:cancelJob", jobId),
    getJobProgress: (jobId) => ipcRenderer.invoke("jinn:partners:getJobProgress", jobId),
    onJobProgress: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: PartnerJobProgressSnapshot): void => {
        listener(snapshot);
      };
      ipcRenderer.on("jinn:partners:jobProgress", handler);
      return () => {
        ipcRenderer.removeListener("jinn:partners:jobProgress", handler);
      };
    },
    checkHealth: (partnerId) => ipcRenderer.invoke("jinn:partners:checkHealth", partnerId),
    probeSessionConfig: (partnerId, force) => ipcRenderer.invoke("jinn:partners:probeSessionConfig", partnerId, force === true),
    getCachedSessionConfig: (partnerId) => ipcRenderer.invoke("jinn:partners:getCachedSessionConfig", partnerId),
  },
  memory: {
    view: () => ipcRenderer.invoke("jinn:memory:view"),
    activeEntries: () => ipcRenderer.invoke("jinn:memory:activeEntries"),
    search: (query, limit, scope) => ipcRenderer.invoke("jinn:memory:search", query, limit, scope),
    knowledgeStatus: () => ipcRenderer.invoke("jinn:memory:knowledgeStatus"),
    listArchivedKnowledge: () => ipcRenderer.invoke("jinn:memory:listArchivedKnowledge"),
    restoreArchivedKnowledge: (input) => ipcRenderer.invoke("jinn:memory:restoreArchivedKnowledge", input),
    saveMain: (content) => ipcRenderer.invoke("jinn:memory:saveMain", content),
    restoreVersion: (versionId) => ipcRenderer.invoke("jinn:memory:restoreVersion", versionId),
    consolidate: () => ipcRenderer.invoke("jinn:memory:consolidate"),
    undoSelfUpdate: (input) => ipcRenderer.invoke("jinn:memory:undoSelfUpdate", input),
    adoptCandidate: (input) => ipcRenderer.invoke("jinn:memory:adoptCandidate", input),
    reviseFromUi: (input) => ipcRenderer.invoke("jinn:memory:reviseFromUi", input),
    listTopicNotes: () => ipcRenderer.invoke("jinn:memory:listTopicNotes"),
    readTopicNote: (topic) => ipcRenderer.invoke("jinn:memory:readTopicNote", topic),
    writeTopicNote: (topic, content) => ipcRenderer.invoke("jinn:memory:writeTopicNote", topic, content),
    deleteTopicNote: (topic) => ipcRenderer.invoke("jinn:memory:deleteTopicNote", topic),
    listSkills: () => ipcRenderer.invoke("jinn:memory:listSkills"),
    listSkillDiagnostics: () => ipcRenderer.invoke("jinn:memory:listSkillDiagnostics"),
    globalSkills: () => ipcRenderer.invoke("jinn:memory:globalSkills"),
    setGlobalSkills: (enabled) => ipcRenderer.invoke("jinn:memory:setGlobalSkills", enabled),
    readSkill: (filePath) => ipcRenderer.invoke("jinn:memory:readSkill", filePath),
    getSkillDetail: (filePath) => ipcRenderer.invoke("jinn:memory:getSkillDetail", filePath),
    readSkillResource: (filePath, relativePath) => ipcRenderer.invoke("jinn:memory:readSkillResource", filePath, relativePath),
    saveSkill: (name, content) => ipcRenderer.invoke("jinn:memory:saveSkill", name, content),
    installExternalSkill: (source) => ipcRenderer.invoke("jinn:memory:installExternalSkill", source),

    listSkillDrafts: () => ipcRenderer.invoke("jinn:memory:listSkillDrafts"),
    approveSkillDraft: (id) => ipcRenderer.invoke("jinn:memory:approveSkillDraft", id),
    discardSkillDraft: (id) => ipcRenderer.invoke("jinn:memory:discardSkillDraft", id),
    updateSkill: (filePath, content, revision) => ipcRenderer.invoke("jinn:memory:updateSkill", filePath, content, revision),
    getSkillDeleteImpact: (filePath) => ipcRenderer.invoke("jinn:memory:getSkillDeleteImpact", filePath),
    deleteSkill: (filePath, options) => ipcRenderer.invoke("jinn:memory:deleteSkill", filePath, options),
    restoreSkill: (trashPath) => ipcRenderer.invoke("jinn:memory:restoreSkill", trashPath),
    openHomeDir: () => ipcRenderer.invoke("jinn:memory:openHomeDir"),
  },
  approvals: {
    listPending: () => ipcRenderer.invoke("jinn:approvals:listPending"),
    resolve: (approvalId, decision, note, alwaysAllowTool, allowSameSite) =>
      ipcRenderer.invoke("jinn:approvals:resolve", approvalId, decision, note, alwaysAllowTool, allowSameSite),
    listToolGrants: () => ipcRenderer.invoke("jinn:safety:listToolGrants"),
    revokeToolGrant: (toolName) => ipcRenderer.invoke("jinn:safety:revokeToolGrant", toolName),
    getPermissionPolicy: () => ipcRenderer.invoke("jinn:safety:getPermissionPolicy"),
    getConversationPermission: (threadId) => ipcRenderer.invoke("jinn:safety:getConversationPermission", threadId),
    setConversationPermission: (threadId, preset) => ipcRenderer.invoke("jinn:safety:setConversationPermission", threadId, preset),
    updatePermissionPolicy: (patch) => ipcRenderer.invoke("jinn:safety:updatePermissionPolicy", patch),
  },
  settings: {
    getConfig: () => ipcRenderer.invoke("jinn:settings:getConfig"),
    updateConfig: (patch) => ipcRenderer.invoke("jinn:settings:updateConfig", patch),
    listModels: () => ipcRenderer.invoke("jinn:settings:listModels"),
    listExtensions: () => ipcRenderer.invoke("jinn:settings:listExtensions"),
    listToolMetadata: () => ipcRenderer.invoke("jinn:settings:listToolMetadata"),
    listExtensionConfigs: () => ipcRenderer.invoke("jinn:settings:listExtensionConfigs"),
    saveExtensionConfig: (extensionId, values) =>
      ipcRenderer.invoke("jinn:settings:saveExtensionConfig", extensionId, values),
    runExtensionAction: (extensionId, actionId, values) =>
      ipcRenderer.invoke("jinn:settings:runExtensionAction", extensionId, actionId, values),
    createLocalExtension: (slug, code) => ipcRenderer.invoke("jinn:settings:createLocalExtension", slug, code),
    reloadExtensions: () => ipcRenderer.invoke("jinn:settings:reloadExtensions"),
    toggleExtension: (id, enabled) => ipcRenderer.invoke("jinn:settings:toggleExtension", id, enabled),
    addPackage: (packageSource) => ipcRenderer.invoke("jinn:settings:addPackage", packageSource),
    removePackage: (id) => ipcRenderer.invoke("jinn:settings:removePackage", id),
    getExtensionDetail: (id) => ipcRenderer.invoke("jinn:settings:getExtensionDetail", id),
    checkPluginUpdates: () => ipcRenderer.invoke("jinn:settings:checkPluginUpdates"),
    updatePlugins: (id) => ipcRenderer.invoke("jinn:settings:updatePlugins", id),
    uninstallPackage: (id) => ipcRenderer.invoke("jinn:settings:uninstallPackage", id),
    deleteLocalExtension: (id) => ipcRenderer.invoke("jinn:settings:deleteLocalExtension", id),
    openLocalExtension: (id) => ipcRenderer.invoke("jinn:settings:openLocalExtension", id),
    upsertMcpServer: (serverId, config) => ipcRenderer.invoke("jinn:settings:upsertMcpServer", serverId, config),
    removeMcpServer: (serverId) => ipcRenderer.invoke("jinn:settings:removeMcpServer", serverId),
    listMcpServers: () => ipcRenderer.invoke("jinn:settings:listMcpServers"),
    saveMcpSecret: (name, value) => ipcRenderer.invoke("jinn:settings:saveMcpSecret", name, value),
    rendererReady: () => ipcRenderer.invoke("jinn:app:rendererReady"),
    listActionAudits: (limit) => ipcRenderer.invoke("jinn:settings:listActionAudits", limit),
    pageActionAudits: (query) => ipcRenderer.invoke("jinn:settings:pageActionAudits", query),
    countUnresolvedActionAudits: () => ipcRenderer.invoke("jinn:settings:countUnresolvedActionAudits"),
    verifyActionAudit: (input) => ipcRenderer.invoke("jinn:settings:verifyActionAudit", input),
    exportBackupArchive: (targetDir) => ipcRenderer.invoke("jinn:settings:exportBackupArchive", targetDir),
    inspectBackupArchive: (archiveDir) => ipcRenderer.invoke("jinn:settings:inspectBackupArchive", archiveDir),
    chooseBackupArchivePath: (kind) => ipcRenderer.invoke("jinn:settings:chooseBackupArchivePath", kind),
    prepareBackupRestore: (archiveDir) => ipcRenderer.invoke("jinn:settings:prepareBackupRestore", archiveDir),
    getBackupRestoreStatus: () => ipcRenderer.invoke("jinn:settings:getBackupRestoreStatus"),
    cancelPendingBackupRestore: () => ipcRenderer.invoke("jinn:settings:cancelPendingBackupRestore"),
    clearBackupRestoreResult: () => ipcRenderer.invoke("jinn:settings:clearBackupRestoreResult"),
    getTelemetrySummary: () => ipcRenderer.invoke("jinn:settings:getTelemetrySummary"),
    pageRunTelemetry: (query) => ipcRenderer.invoke("jinn:settings:pageRunTelemetry", query),
    pickDirectory: () => ipcRenderer.invoke("jinn:settings:pickDirectory"),
    exportBackup: () => ipcRenderer.invoke("jinn:settings:exportBackup"),
    openDataDir: () => ipcRenderer.invoke("jinn:settings:openDataDir"),
    getGitDiff: (cwd) => ipcRenderer.invoke("jinn:settings:getGitDiff", cwd),
  },
};

contextBridge.exposeInMainWorld("jinn", api);
// Optional features publish their own bridge objects; the app's bridge above does not mention them.
exposeProviderIcons();
