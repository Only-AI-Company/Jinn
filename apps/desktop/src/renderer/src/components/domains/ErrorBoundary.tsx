import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

interface ErrorBoundaryProps {
  readonly children: ReactNode;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
  readonly message: string;
}

/**
 * Top-level React ErrorBoundary adhering to the 3-part error standard:
 * what happened + what to do + what is safe.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "界面渲染出现未预期异常。",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Jinn UI ErrorBoundary]", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex h-screen w-screen items-center justify-center bg-background p-8 text-foreground">
        <div className="flex max-w-md flex-col gap-3 rounded-2xl border border-destructive/30 bg-card p-6 shadow-raised">
          <div className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="size-5 shrink-0" />
            <h1 className="text-[15px] font-semibold">界面出现渲染异常</h1>
          </div>
          <p className="text-xs leading-relaxed text-foreground">{this.state.message}</p>
          <p className="text-xs text-muted-foreground">
            请点击下方按钮重新加载界面；你的所有对话记录、长期记忆、密钥库与目标数据均已安全保存在本地磁盘，不会丢失。
          </p>
          <div className="mt-1 flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => this.setState({ hasError: false, message: "" })}
            >
              尝试恢复
            </Button>
            <Button size="sm" variant="default" onClick={() => window.location.reload()}>
              <RotateCcw className="size-3.5" />
              重新加载窗口
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
