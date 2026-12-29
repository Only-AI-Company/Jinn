import { BROWSER_STEP_FACTS_KEY, type BrowserStepFacts } from "@shared/hostBridge";

/**
 * Where a browser call was made, as the browser package kept it with the call's result. The person may
 * say "always ask me about this" on the step long after — after a reload, a restart — and the site is
 * known only at the time.
 */
export function browserStepFactsOf(details: unknown): BrowserStepFacts | null {
  if (typeof details !== "object" || details === null) return null;
  const facts = (details as Record<string, unknown>)[BROWSER_STEP_FACTS_KEY];
  if (typeof facts !== "object" || facts === null) return null;
  const { site, tool, subject, what, savedFile } = facts as Record<string, unknown>;
  if (typeof site !== "string" || typeof tool !== "string") return null;
  return {
    site,
    tool,
    ...(typeof subject === "string" && subject !== "" ? { subject } : {}),
    ...(typeof what === "string" && what !== "" ? { what } : {}),
    ...(typeof savedFile === "string" && savedFile !== "" ? { savedFile } : {}),
  };
}
