// The first import of the main module, so that it is read before any other: what another module
// throws while it is read is caught here. Until 2026-12-14 a failure of that kind had nothing to
// receive it — the app stayed in the Dock with no window and kept no record.
import { app, dialog } from "electron";
import { catchWhatEscapes, exitOnFatalStartup } from "./startupFailures";

/**
 * Receives what escapes while the main module loads, and shows it, keeps it and leaves as any
 * other start that cannot go on. The directory a start was told to use is read here as the main
 * module reads it a moment later: it has not been set on the app yet this early.
 */
export const releaseStartupGuard = catchWhatEscapes((error) =>
  exitOnFatalStartup(error, {
    app: {
      getPath: (name) => process.env.JINN_USER_DATA_DIR?.trim() || app.getPath(name),
      getVersion: () => app.getVersion(),
      exit: (code) => app.exit(code),
    },
    showErrorBox: (title, body) => dialog.showErrorBox(title, body),
  }),
);

// For the real app, built, to be started once with a module that cannot load: the acceptance run
// asks for it by this switch, as it asks for no box by `JINN_STARTUP_ERROR_BOX`.
if (process.env.JINN_STARTUP_FAIL_LOAD === "1") {
  throw new Error("验收：主模块加载期失败");
}
