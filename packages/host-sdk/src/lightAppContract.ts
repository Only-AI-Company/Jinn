export type LightAppKind = "static" | "service";
export type LightAppStatus = "stopped" | "starting" | "running" | "error";

/** Live state from the existing registry and runner, not an inventory of business records. */
export interface LightAppView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string | null;
  readonly kind: LightAppKind;
  readonly dirPath: string;
  readonly manifestValid: boolean;
  readonly autoStart?: boolean;
  readonly status: LightAppStatus;
  readonly url: string | null;
  readonly errorMessage: string | null;
}
export type LightAppAction = "launch" | "stop" | "restart";
export interface HostLightAppsFacet {
  list(scope: { readonly sessionId: string }): Promise<readonly LightAppView[]>;
  get(scope: { readonly sessionId: string }, id: string): Promise<LightAppView | null>;
  control(scope: { readonly sessionId: string }, id: string, action: LightAppAction): Promise<LightAppView>;
  logs(scope: { readonly sessionId: string }, id: string): Promise<readonly string[]>;
}
