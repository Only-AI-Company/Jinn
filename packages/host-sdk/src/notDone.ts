/**
 * The words of a call that was held back, in one place: the host decides and writes them, and a
 * tool that asks the host from inside its own run — a request for a wider allowance — reports them
 * the same way. Every sentence that says a call was not let through starts with the lead; the
 * conversation, the run's record and the counters tell the kinds apart by what follows it.
 */
export const NOT_DONE_LEAD = "这次操作没有执行：";

/**
 * Told to a run nobody is watching. The model is asked to park the step in its final report and
 * carry on; no card is created and nothing is dispatched. After the lead, it is what a step that
 * waits for the person says, and the conversation reads it as that.
 */
export const UNATTENDED_NOTE =
  "当前这次运行没有人守着（由定时任务或后台任务发起），不会停下来等待人工审批。请把它作为需要你拍板的待办写进最终汇报（做什么、在哪个服务或页面、为什么），然后继续完成其余可以自主执行的步骤；这一步没有执行，也没有任何外部改动。";
