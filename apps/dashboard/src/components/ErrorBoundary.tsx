import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button, EmptyState } from "@linketic/ui";

const CHUNK_ERROR_RE =
  /chunkloaderror|loading chunk|failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i;

const STACK_OR_ENGLISH_ERROR_RE =
  /(?:\bat\s+\S+|\b(?:typeerror|referenceerror|syntaxerror|rangeerror|urierror|evalerror|error)\b|https?:\/\/|\/assets\/|\.tsx?:|\.jsx?:|\.mjs:|\.js:)/i;

/** 判断错误是否属于动态分包加载失败（如发版后旧版缓存失效） */
export function isChunkLoadError(error: unknown): boolean {
  const name =
    error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return CHUNK_ERROR_RE.test(`${name} ${message}`);
}

/** 面向用户的安全简体中文错误文案，绝不向页面泄漏英文异常或调用堆栈 */
export function formatSafeUiErrorMessage(error: unknown): string {
  if (isChunkLoadError(error)) {
    return "页面资源已更新或加载失败，请刷新页面以获取最新版本。";
  }
  const raw =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";
  if (!raw || raw.length > 160 || raw.includes("\n") || STACK_OR_ENGLISH_ERROR_RE.test(raw)) {
    return "页面渲染遇到未预期的错误，请点击重试或刷新页面。";
  }
  // 仅保留以简体中文为主的简短业务提示
  if (!/[\u4e00-\u9fff]/.test(raw)) {
    return "页面渲染遇到未预期的错误，请点击重试或刷新页面。";
  }
  return raw;
}

export function RouteErrorFallback({
  error,
  reset,
}: {
  error: unknown;
  reset?: () => void;
}) {
  const chunkFailed = isChunkLoadError(error);
  const title = chunkFailed ? "页面资源加载失败" : "页面加载异常";
  const description = formatSafeUiErrorMessage(error);

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-xl items-center justify-center p-6">
      <div className="dash-panel w-full p-8">
        <EmptyState
          kind="error"
          title={title}
          description={description}
          action={
            <Button
              variant="primary"
              onClick={() => {
                if (chunkFailed || !reset) {
                  window.location.reload();
                  return;
                }
                reset();
              }}
            >
              {chunkFailed ? "刷新页面重试" : "重试加载"}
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

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: unknown;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      error,
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 生产环境应接入脱敏错误上报，严禁记录凭证、堆栈明细或请求体。
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null });
  };

  override render() {
    if (this.state.hasError) {
      return <RouteErrorFallback error={this.state.error} reset={this.handleReset} />;
    }

    return this.props.children;
  }
}
