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
      message: error.message || "运营后台渲染遇到未预期错误。",
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 禁止在此输出凭证或员工会话信息。
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: "" });
  };

  override render() {
    if (this.state.hasError) {
      return (
        <main className="mx-auto flex min-h-[60vh] max-w-xl items-center justify-center p-6">
          <div className="adm-panel w-full p-8">
            <EmptyState
              kind="error"
              title="后台页面异常"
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
                  返回工作台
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
