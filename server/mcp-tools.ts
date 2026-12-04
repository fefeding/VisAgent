/** MCP 对外工具定义：只暴露当前绑定的那一个应用 Agent，不接受 agentId 参数。 */
import { GUI_TOOL_SCHEMAS } from './gui-tool-schemas';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: any;
  annotations: Record<string, boolean>;
}

const readonly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const action = { readOnlyHint: false, idempotentHint: false, openWorldHint: false };
const idempotent = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };

const AGENT_TOOLS: McpToolDef[] = [
  {
    name: 'agent_info',
    description: 'Get information about the VisAgent app agent attached to this conversation, including its name, focus target and whether it is currently running. No side effects.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readonly,
  },
  {
    name: 'agent_tasks_read',
    description: 'Read the independent task queue of the attached app agent, including each task’s ordered execution steps and current status. Use this first when the user asks you to continue or execute steps recorded in VisAgent.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum tasks to return. Default 20.' },
        status: {
          type: 'string',
          enum: ['pending', 'running', 'done', 'failed', 'cancelled'],
          description: 'Optional status filter.',
        },
      },
      additionalProperties: false,
    },
    annotations: readonly,
  },
  {
    name: 'agent_task_create',
    description: 'Create a task in the attached app agent’s independent task queue. Use for multi-step GUI work that should be visible in VisAgent.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        goal: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'goal'],
      additionalProperties: false,
    },
    annotations: action,
  },
  {
    name: 'agent_task_update',
    description: 'Update a task’s status, steps or result in the attached app agent’s task queue. Status: pending, running, done, failed, cancelled.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'cancelled'] },
        steps: { type: 'array', items: { type: 'string' } },
        result: { type: 'string' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    annotations: action,
  },
  {
    name: 'agent_run_task',
    description: 'Delegate a complete task to the attached VisAgent app agent. VisAgent runs its own AI loop with GUI tools and returns the final report. Use this when the user wants VisAgent to finish the work instead of driving individual GUI tools from this conversation. Does not launch apps unless the task explicitly requires it.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The task description to hand over to the VisAgent app agent.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    annotations: action,
  },
  {
    name: 'agent_stop',
    description: 'Stop the currently running VisAgent AI operation for the attached app agent. This does not close or quit the target application.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: idempotent,
  },
  {
    name: 'agent_detach',
    description: 'Detach the app agent from this conversation once the task is finished, so no further tools can operate on it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: idempotent,
  },
];

export const MCP_TOOL_DEFINITIONS: McpToolDef[] = [
  ...AGENT_TOOLS,
  ...GUI_TOOL_SCHEMAS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
    annotations: tool.annotations,
  })),
];

export const MCP_AGENT_TOOL_NAMES = new Set(AGENT_TOOLS.map((tool) => tool.name));
export const MCP_GUI_TOOL_NAMES = new Set(GUI_TOOL_SCHEMAS.map((tool) => tool.name));
export const MCP_TOOL_NAMES = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
export const MCP_SAMPLE_TOOL = 'agent_tasks_read';
