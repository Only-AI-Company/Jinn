/** The shape of a browser tab that host logic needs, whether it is an Electron view or a real Chrome page. */
export interface BrowserTabWebContentsLike {
  isDestroyed(): boolean;
  getURL(): string;
  getTitle(): string;
  stop(): void;
  isCrashed(): boolean;
  readonly navigationHistory: {
    canGoBack(): boolean;
    goBack(): void;
    canGoForward(): boolean;
    goForward(): void;
  };
  reload(): void;
  openDevTools(options?: { readonly mode?: string }): void;
}

export interface BrowserTabLike {
  readonly threadId?: string;
  readonly tabId: string;
  readonly profileId: string;
  readonly webContents: BrowserTabWebContentsLike;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  favicon: string | null;
  hasOpenedPage: boolean;
  lastLoadError: string | null;
  visibleInPane: boolean;
  crashRecovering: boolean;
}
