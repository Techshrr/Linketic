import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, EmptyState } from "@linketic/ui";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  isChunkError: boolean;
}

const CHUNK_LOAD_ERROR_RE =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed|error loading dynamically imported module/i;

function isChunkLoadError(error: Error | null | undefined): boolean {
  if (!error) return false;
  return error.name === "ChunkLoadError" || CHUNK_LOAD_ERROR_RE.test(error.message ?? "");
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    message: "",
    isChunkError: false,
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const chunkError = isChunkLoadError(error);
    return {
      hasError: true,
      isChunkError: chunkError,
      message: chunkError
        ? "检测到新版本发布或页面模块资源加载失败，点击「重试加载」将刷新页面以获取最新资源。"
        : error.message || "运营后台渲染遇到未预期错误。",
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 禁止在此输出凭证或员工会话信息。
  }

  private handleReset = () => {
    if (this.state.isChunkError) {
      window.location.reload();
      return;
    }
    this.setState({ hasError: false, message: "", isChunkError: false });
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
