import { DomainChanges } from "../../src/main/domain/domainChanges";
import { GoalService } from "../../src/main/domain/goalService";
import { InboxService } from "../../src/main/domain/inboxService";
import { InboxSourceRegistry } from "../../src/main/pi/inboxSourceRegistry";
import type { JinnRepositories } from "../../src/main/storage/repositories";
import type { ManagedExtensionInfo } from "../../src/shared/domain";

/** The goal and inbox services over real repositories, with a change bus the test can listen to. */
export function domainRig(
  repos: JinnRepositories,
  extensions: {
    ensureResolved(): Promise<unknown>;
    listExtensions?: () => readonly ManagedExtensionInfo[] | Promise<readonly ManagedExtensionInfo[]>;
  },
): {
  readonly domainChanges: DomainChanges;
  readonly goalService: GoalService;
  readonly inboxService: InboxService;
} {
  const domainChanges = new DomainChanges();
  return {
    domainChanges,
    goalService: new GoalService(repos, domainChanges),
    inboxService: new InboxService(
      repos,
      new InboxSourceRegistry(),
      {
        ensureResolved: () => extensions.ensureResolved(),
        listExtensions: extensions.listExtensions ?? (() => []),
      },
      domainChanges,
    ),
  };
}
