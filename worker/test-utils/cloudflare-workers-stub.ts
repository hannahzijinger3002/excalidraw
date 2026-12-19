// Vitest 专用桩：cloudflare:workers 在测试环境不存在。
// 仅经 vitest.config.mts 的 resolve.alias 被引用；生产构建从不加载本文件。
// 不从这里再导入 cloudflare:workers 的任何内容。
export class DurableObject<Env = unknown> {
  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: Env,
  ) {}
}
