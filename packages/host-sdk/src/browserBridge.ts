/**
 * Lean Browser orchestration facet shared between Electron Main Host and `@jinn/pi-ext-browser`.
 *
 * All page inspection and interaction tools are provided directly by Microsoft's official
 * `@playwright/mcp` over Pi 1.8.0's native `createMcpExtension` against an isolated silent Chrome
 * CDP endpoint. This facet carries ONLY Jinn-specific orchestration: multi-identity switching,
 * human takeover / login handoff, and live Workbench status synchronization.
 */

export interface BrowserIdentitySwitchResult {
  readonly profileId: string;
  readonly profileName: string;
  readonly mode: "embedded" | "headless" | "headed" | "external";
  readonly activeUrl: string;
  readonly cdpEndpoint: string;
}

export interface BrowserActivePageSummary {
  readonly profileId: string;
  readonly url: string;
  readonly title: string;
}

export interface BrowserHandoffResult {
  readonly resumed: boolean;
  readonly interruptedBySteer?: boolean;
  /** The person chose not to do what was asked. */
  readonly declinedByUser?: boolean;
  readonly url: string;
}

export interface BrowserSiteBindResult {
  readonly siteId: string;
  readonly domain: string;
  readonly profileId: string;
  readonly profileName: string;
}
