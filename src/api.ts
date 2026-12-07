import type { AgentEvent } from '../server/types';

async function request<T = any>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败 ${response.status}`);
  return data as T;
}

export const api = {
  capabilities: () => request('/api/desktop/capabilities'),
  openApps: () => request('/api/desktop/apps'),
  runningApps: () => request('/api/desktop/running-apps'),
  installedApps: () => request('/api/desktop/installed-apps'),
  appIdentityFromPath: (target: string) => request('/api/desktop/app-identity', { method: 'POST', body: JSON.stringify({ path: target }) }),
  appStatus: (id: string) => request(`/api/agents/${id}/app`),
  unbindApp: (id: string) => request(`/api/agents/${id}/app`, { method: 'DELETE' }),
  startApp: (id: string) => request(`/api/agents/${id}/app/start`, { method: 'POST' }),
  stopApp: (id: string) => request(`/api/agents/${id}/app/stop`, { method: 'POST' }),
  restartApp: (id: string) => request(`/api/agents/${id}/app/restart`, { method: 'POST' }),
  launchAgent: (id: string) => request(`/api/agents/${id}/launch`, { method: 'POST' }),
  permissions: () => request('/api/desktop/permissions', { method: 'POST' }),
  screenshot: (maxEdge?: number, agentId?: string) => request('/api/desktop/screenshot', { method: 'POST', body: JSON.stringify({ maxEdge, agentId }) }),
  input: (payload: any) => request('/api/desktop/input', { method: 'POST', body: JSON.stringify(payload) }),
  config: () => request('/api/config'),
  updateConfig: (patch: any) => request('/api/config', { method: 'PATCH', body: JSON.stringify(patch) }),
  agents: () => request('/api/agents'),
  createAgent: (payload: any) => request('/api/agents', { method: 'POST', body: JSON.stringify(payload) }),
  updateAgent: (id: string, payload: any) => request(`/api/agents/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteAgent: (id: string) => request(`/api/agents/${id}`, { method: 'DELETE' }),
  conversation: (id: string) => request(`/api/agents/${id}/conversation`),
  clearConversation: (id: string) => request(`/api/agents/${id}/conversation`, { method: 'DELETE' }),
  tasks: (id: string) => request(`/api/agents/${id}/tasks`),
  updateTask: (id: string, taskId: string, patch: any) => request(`/api/agents/${id}/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteTask: (id: string, taskId: string) => request(`/api/agents/${id}/tasks/${taskId}`, { method: 'DELETE' }),
  addWorkflow: (id: string, payload: any) => request(`/api/agents/${id}/memory/workflows`, { method: 'POST', body: JSON.stringify(payload) }),
  deleteWorkflow: (id: string, workflowId: string) => request(`/api/agents/${id}/memory/workflows/${workflowId}`, { method: 'DELETE' }),
  addFact: (id: string, payload: any) => request(`/api/agents/${id}/memory/facts`, { method: 'POST', body: JSON.stringify(payload) }),
  deleteFact: (id: string, factId: string) => request(`/api/agents/${id}/memory/facts/${factId}`, { method: 'DELETE' }),
  memory: (id: string) => request(`/api/agents/${id}/memory`),
  chat: (id: string, text: string) => request(`/api/agents/${id}/chat`, { method: 'POST', body: JSON.stringify({ text }) }),
  stop: (id: string) => request(`/api/agents/${id}/stop`, { method: 'POST' }),
  status: () => request('/api/status'),
};

type EventHandler = (event: AgentEvent) => void;

export function connectEvents(handler: EventHandler, onReconnect?: () => void): () => void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let reconnectTimer = 0;

  const connect = () => {
    if (closed) return;
    ws = new WebSocket(`${protocol}//${location.host}/ws`);
    ws.onopen = () => {
      retry = 0;
      if (onReconnect) onReconnect();
    };
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type !== 'ready') handler(data as AgentEvent);
      } catch { /* ignore malformed events */ }
    };
    ws.onclose = () => {
      if (closed) return;
      retry = Math.min(retry + 1, 5);
      reconnectTimer = window.setTimeout(connect, 500 * retry);
    };
    ws.onerror = () => ws?.close();
  };
  connect();
  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
  };
}
