import type { JinnPaths } from "../storage/paths";
import type { ConfigStore } from "../storage/configStore";
import type { JinnRepositories } from "../storage/repositories";
import type { DomainChanges } from "../domain/domainChanges";
import type { InboxService } from "../domain/inboxService";
import type { PiSessionHost } from "../pi/sessionHost";
import type { NotificationService } from "../notifications/notificationService";
import { rhythmSchedulerEvents, type SystemNotification } from "../lifecycle/desktopIntegration";
import { createRhythmDispatcher, type RhythmDispatcherDeps } from "./rhythmDispatcher";
import type { ResourceLeaseCoordinator } from "../domain/resourceLeaseCoordinator";
import type { GoalService } from "../domain/goalService";
import type { PartnerManager } from "../partners/partnerManager";
import type { ExtensionManager } from "../pi/extensionManager";
import { RhythmScheduler, type RhythmSchedulerEvents } from "./rhythmScheduler";

export interface RhythmWiringDeps {
  readonly configStore: ConfigStore;
  readonly changes: DomainChanges;
  readonly repos: JinnRepositories;
  readonly paths: JinnPaths;
  readonly sessionHost: PiSessionHost;
  readonly inboxService: Pick<InboxService, "syncSource" | "whenSyncSettled" | "freshness">;
  readonly notify: (notice: SystemNotification) => void;
  readonly notifications: NotificationService;
  readonly goalService?: GoalService;
  readonly partnerManager?: Pick<PartnerManager, "getPartner">;
  readonly extensionManager?: Pick<ExtensionManager, "listExtensions">;
  readonly leaseCoordinator?: ResourceLeaseCoordinator;
  readonly runTaskTick?: RhythmDispatcherDeps["runTaskTick"];
  readonly onTick?: RhythmSchedulerEvents["onTick"];
  /** Optional pre-claim gate for model-consuming `agent` lane rhythms (e.g. daily budget guard). */
  readonly beforeAgentClaim?: RhythmSchedulerEvents["beforeAgentClaim"];
}

/** The scheduler, its two-lane executor and the events that turn runs into notices and rows. */
export function createRhythmSchedulerWiring(deps: RhythmWiringDeps): RhythmScheduler {
  const baseEvents = rhythmSchedulerEvents(
    deps.notify,
    (rhythm, outcome) => {
      deps.notifications.rhythmSettled(rhythm, outcome);
      if (outcome.status === "no_progress" && rhythm.goalId && deps.goalService) {
        void deps.goalService.getGoal(rhythm.goalId).then((goal) => {
          const count = goal?.workingState?.consecutiveNoProgressRuns ?? 0;
          if (goal && count >= 2) deps.notifications.goalStalled({ id: goal.id, title: goal.title }, count);
        }).catch((error: unknown) => console.warn(`[Jinn Rhythm] stall notification lookup failed: ${String(error)}`));
      }
    },
    (rhythm, message) => {
      if (rhythm.action?.kind === "inbox_sync" && rhythm.action.sourceId) {
        deps.notifications.sourcePaused(rhythm.action.sourceId, message);
        return;
      }
      if (rhythm.id) deps.notifications.rhythmPaused({ id: rhythm.id, title: rhythm.title }, message);
    },
  );
  const events: RhythmSchedulerEvents = {
    ...baseEvents,
    ...(deps.onTick ? { onTick: deps.onTick } : {}),
    ...(deps.beforeAgentClaim ? { beforeAgentClaim: deps.beforeAgentClaim } : {}),
    ...(deps.leaseCoordinator ? { leaseCoordinator: deps.leaseCoordinator } : {}),
  };
  const executor = createRhythmDispatcher({
    wake: { paths: deps.paths, repos: deps.repos, sessionHost: deps.sessionHost, inbox: deps.inboxService,
      ...(deps.goalService ? { goalService: deps.goalService } : {}),
      ...(deps.partnerManager ? { partnerManager: deps.partnerManager } : {}),
      ...(deps.extensionManager ? { extensionManager: deps.extensionManager } : {}),
    },
    inbox: deps.inboxService,
    ...(deps.runTaskTick ? { runTaskTick: deps.runTaskTick } : {}),
  });
  const scheduler = new RhythmScheduler(
    deps.configStore,
    deps.changes,
    deps.repos,
    executor,
    undefined,
    undefined,
    events,
    {
      bootAgentDelayMs: 30_000,
      misfireGraceMs: 60 * 60_000,
      isUserInteractiveBusy: () => deps.sessionHost.hasActiveInteractiveTurn(),
    },
  );
  deps.sessionHost.onTurnSettled(() => {
    scheduler.drainDeferred();
  });
  return scheduler;
}
