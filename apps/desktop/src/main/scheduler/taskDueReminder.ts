import type { NotificationService } from "../notifications/notificationService";
import type { TaskRepository } from "../storage/taskRepository";

/** The zero-token deadline check. It only reads tasks and writes notification rows. */
export class TaskDueReminder {
  private checking: Promise<void> | null = null;

  constructor(
    private readonly tasks: Pick<TaskRepository, "listDueTasks">,
    private readonly notifications: Pick<NotificationService, "taskDue">,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  checkNow(now = this.clock()): Promise<void> {
    if (this.checking) return this.checking;
    this.checking = this.run(now).finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async run(now: Date): Promise<void> {
    const tasks = await this.tasks.listDueTasks(now.toISOString());
    for (const task of tasks) {
      if (task.dueAt) {
        this.notifications.taskDue({ id: task.id, title: task.title, dueAt: task.dueAt });
      }
    }
  }
}
