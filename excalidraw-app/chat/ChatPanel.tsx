import { useMemo, useState } from "react";

import "./ChatPanel.scss";

const BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface ToolUse {
  name: string;
  ok: boolean;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  toolsUsed?: ToolUse[];
  finishReason?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const ChatPanel = () => {
  const [isOpen, setIsOpen] = useState(false);
  // 密码只保存在当前组件 state，不写入任何存储或日志。
  const [password, setPassword] = useState("");
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const boardId = useMemo(() => {
    const value = new URLSearchParams(window.location.search).get("boardId");
    return value !== null && BOARD_ID_PATTERN.test(value) ? value : null;
  }, []);
  const isBoardIdValid = boardId !== null;

  if (!isOpen) {
    return (
      <button
        type="button"
        className="chat-panel-toggle"
        aria-label="打开白板聊天面板"
        onClick={() => setIsOpen(true)}
      >
        聊天
      </button>
    );
  }

  const sendMessage = async () => {
    const text = input.trim();
    if (!text || pending || boardId === null || password.length === 0) {
      return;
    }
    const history: ChatMessage[] = [
      ...messages,
      { role: "user", content: text },
    ];
    setPending(true);
    setError("");
    try {
      const response = await fetch(
        `/api/chat?boardId=${encodeURIComponent(boardId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${password}`,
          },
          // 只发送 role 和 content，不带 toolsUsed、系统提示、密码或工具结果。
          body: JSON.stringify({
            messages: history.map(({ role, content }) => ({ role, content })),
          }),
        },
      );
      const data: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message =
          isRecord(data) && typeof data.error === "string"
            ? data.error
            : `请求失败（HTTP ${response.status}）`;
        throw new Error(message);
      }
      const record = isRecord(data) ? data : {};
      const messageRecord = isRecord(record.message) ? record.message : {};
      const content =
        typeof messageRecord.content === "string" ? messageRecord.content : "";
      const rawTools = Array.isArray(record.toolsUsed) ? record.toolsUsed : [];
      const toolsUsed = rawTools.filter(
        (tool): tool is ToolUse =>
          isRecord(tool) &&
          typeof tool.name === "string" &&
          typeof tool.ok === "boolean",
      );
      setMessages([
        ...history,
        {
          role: "assistant",
          content,
          toolsUsed,
          finishReason:
            typeof record.finishReason === "string"
              ? record.finishReason
              : undefined,
        },
      ]);
      setInput("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "请求失败，请稍后重试");
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="chat-panel" aria-label="白板聊天面板">
      <header className="chat-panel__header">
        <span className="chat-panel__title">白板聊天</span>
        <button
          type="button"
          className="chat-panel__close"
          aria-label="收起聊天面板"
          onClick={() => setIsOpen(false)}
        >
          ×
        </button>
      </header>

      {!isBoardIdValid ? (
        <p className="chat-panel__notice">
          无法确定要操作的白板：boardId 缺失或非法，聊天功能不可用。
        </p>
      ) : (
        <>
          <div className="chat-panel__password">
            <input
              type="password"
              autoComplete="off"
              aria-label="聊天密码"
              placeholder="聊天密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {password.length === 0 && (
              <p className="chat-panel__notice">请输入聊天密码</p>
            )}
          </div>

          <div className="chat-panel__messages" aria-live="polite">
            {messages.length === 0 && (
              <p className="chat-panel__notice">
                描述你想要的白板内容，助手会通过 MCP 更新当前白板。
              </p>
            )}
            {messages.map((message, index) => (
              <div
                key={index}
                className={
                  message.role === "user"
                    ? "chat-message chat-message--user"
                    : "chat-message chat-message--assistant"
                }
              >
                <div className="chat-message__text">{message.content}</div>
                {message.toolsUsed && message.toolsUsed.length > 0 && (
                  <ul className="chat-message__tools">
                    {message.toolsUsed.map((tool, toolIndex) => (
                      <li key={toolIndex}>
                        {tool.name}
                        {tool.ok ? "（成功）" : "（失败）"}
                      </li>
                    ))}
                  </ul>
                )}
                {message.finishReason === "step_limit" && (
                  <div className="chat-message__limit">已达工具调用上限</div>
                )}
              </div>
            ))}
            {pending && (
              <div className="chat-message chat-message--pending">
                助手正在处理…
              </div>
            )}
          </div>

          {error && (
            <div className="chat-panel__error" role="alert">
              {error}
            </div>
          )}

          <form
            className="chat-panel__form"
            onSubmit={(event) => {
              event.preventDefault();
              void sendMessage();
            }}
          >
            <input
              aria-label="消息输入框"
              placeholder="描述你想要的白板内容"
              value={input}
              disabled={pending}
              onChange={(event) => setInput(event.target.value)}
            />
            <button
              type="submit"
              aria-label="发送消息"
              disabled={
                pending || input.trim().length === 0 || password.length === 0
              }
            >
              发送
            </button>
          </form>
        </>
      )}
    </section>
  );
};
