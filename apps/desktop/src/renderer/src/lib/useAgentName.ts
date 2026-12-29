import { useMemo } from "react";
import { useAppStore } from "@/store/useAppStore";
import { mainAgentName, withAgentName } from "./agentName";

/** The main agent's configured name, live: renaming it in settings changes the copy at once. */
export function useAgentName(): string {
  return useAppStore((state) => mainAgentName(state.partners));
}

/** For copy written with `{{agent}}`: returns a function that fills it for this render. */
export function useAgentCopy(): (template: string) => string {
  const name = useAgentName();
  return useMemo(() => (template: string) => withAgentName(template, name), [name]);
}
