/** 生成随 AI 对话引用携带的临时 MCP 上下文。纯函数，便于单测。 */

export interface AttachedAgentInfo {
  agentId: string;
  name: string;
  category?: string;
  description?: string;
}

export interface BridgeContext {
  command: string;
  args: string[];
  env: Record<string, string>;
  tools: string[];
}

const quote = (value: string): string => JSON.stringify(value);

export function buildChatReference(agent: AttachedAgentInfo, bridge: BridgeContext): string {
  const sampleTool = 'agent_tasks_read';
  const sampleArgs = quote('{}');
  const envPrefix = Object.entries(bridge.env)
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join(' ');
  const bridgeCall = [
    ...(envPrefix ? [`${envPrefix} `] : []),
    quote(bridge.command),
    ...bridge.args.map(quote),
    '--call',
    sampleTool,
    sampleArgs,
  ].join(' ');
  const mcpLink = JSON.stringify({
    type: 'stdio',
    command: bridge.command,
    args: bridge.args,
    env: bridge.env,
  });

  return [
    `[channel] agent=${agent.agentId} name=${agent.name}${agent.category ? ` type=${agent.category}` : ''}`,
    `[mcp] ${mcpLink}`,
    `[bridge] ${bridgeCall}`,
    `[tools] ${bridge.tools.join(' ')}`,
    '[valid] 仅在当前应用 Agent 绑定期间有效；解除绑定后自动失效。[mcp] 是随引用带入的临时 stdio MCP 入口，[bridge] 是一次性命令；两者都不写入或修改任何 MCP 配置文件。服务重启 / 端口变化后重新添加到对话即可。 Only valid while this app agent is attached. The [mcp] entry and [bridge] command are carried by this reference; neither writes or modifies any MCP config file. Re-attach after the service restarts or its port changes.',
  ].join('\n');
}

export function buildChatPrompt(agent: AttachedAgentInfo, reference: string, chinese: boolean): string {
  const intro = chinese
    ? `[VisAgent] 已添加应用「${agent.name}」。请先读取下方通道信息中的任务执行步骤（agent_tasks_read），由你识别并逐步执行；执行后用 agent_task_update 更新任务状态。需要看屏幕时先 desktop_screenshot。不要修改任何 MCP 配置，也不要手写 HTTP 请求。\n\n`
    : `[VisAgent] App "${agent.name}" is attached. Read its task execution steps with agent_tasks_read first, identify and execute them step by step, then update task status with agent_task_update. Use desktop_screenshot before GUI actions. Do not modify any MCP config or hand-write HTTP requests.\n\n`;
  return intro + reference;
}
