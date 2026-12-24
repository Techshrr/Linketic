import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, EmptyState } from "@linketic/ui";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "页面渲染遇到未预期的错误。",
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 生产环境应接入脱敏错误上报，严禁记录凭证或请求体。
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: "" });
  };

  override render() {
    if (this.state.hasError) {
      return (
        <main className="mx-auto flex min-h-[60vh] max-w-xl items-center justify-center p-6">
          <div className="dash-panel w-full p-8">
            <EmptyState
              kind="error"
              title="页面加载异常"
              description={this.state.message}
              action={
                <Button variant="primary" onClick={this.handleReset}>
                  重试加载
                </Button>
              }
              secondaryAction={
                <Button
                  variant="secondary"
                  onClick={() => {
                    window.location.assign("/");
                  }}
                >
                  返回控制台首页
                </Button>
              }
            />
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
