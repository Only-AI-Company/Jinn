import { Component, type ErrorInfo, type ReactNode } from "react";

interface SilentBoundaryProps {
  readonly children: ReactNode;
}

interface SilentBoundaryState {
  readonly failed: boolean;
}

/**
 * Keeps a failure inside this optional feature. The app's own ErrorBoundary takes the whole window
 * down with a recovery screen, which is right for the app and wrong for a logo: here anything that
 * throws only leaves no icon.
 */
export class SilentBoundary extends Component<SilentBoundaryProps, SilentBoundaryState> {
  state: SilentBoundaryState = { failed: false };

  static getDerivedStateFromError(): SilentBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.warn("[provider-icons] 图标未显示：", error.message, info.componentStack);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
