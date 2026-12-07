/**
 * VisAgent 服务入口：Express REST + WebSocket 事件推送。
 * 开发模式由 tsx 直接运行本文件；生产模式由 server.js 加载 dist/server/index.js。
 */
import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { WebSocketServer, WebSocket } from 'ws';
import { agentRegistry } from './services/agent-registry';
import { workspaceService } from './services/workspace.service';
import { configService } from './services/config.service';
import { desktopService } from './services/desktop.service';
import { appResolver } from './services/app-resolver.service';
import { aiService } from './services/ai.service';
import { mcpBridgeService } from './services/mcp-bridge.service';
import type { AgentEvent } from './types';

const PORT = Number(process.env.VISAGENT_PORT || 8787);
const HOST = process.env.VISAGENT_HOST || '127.0.0.1';

const wsClients = new Set<WebSocket>();

function broadcast(event: AgentEvent): void {
  const payload = JSON.stringify(event);
  for (const ws of wsClients) {
    try { if (ws.readyState === WebSocket.OPEN) ws.send(payload); } catch { /* ignore */ }
  }
}

function asyncRoute(fn: (req: express.Request, res: express.Response) => Promise<void>) {
  return (req: express.Request, res: express.Response) => {
    fn(req, res).catch((err: any) => {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    });
  };
}

export function createApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: '20mb' }));

  // ---- 桌面能力 ----
  app.get('/api/desktop/capabilities', asyncRoute(async (_req, res) => {
    res.json({ ok: true, capabilities: await desktopService.capabilities() });
  }));

  app.post('/api/desktop/permissions', asyncRoute(async (_req, res) => {
    res.json({ ok: true, ...(await desktopService.openPermissionSettings()) });
  }));

  // 手动控制：仅在配置允许键鼠注入时生效
  app.post('/api/desktop/input', asyncRoute(async (req, res) => {
    if (!configService.get().allowInput) {
      res.status(403).json({ ok: false, error: '键鼠注入已被用户关闭，请先在设置中开启' });
      return;
    }
    try {
      await desktopService.applyInput(req.body || {});
      res.json({ ok: true });
    } catch (err: any) {
      res.json({ ok: false, error: err?.message || String(err) });
    }
  }));

  app.post('/api/desktop/screenshot', asyncRoute(async (req, res) => {
    const agentId = String(req.body?.agentId || '');
    const agent = agentId ? agentRegistry.get(agentId) : undefined;
    const maxEdge = Number(req.body?.maxEdge) || 0;
    // 预览按会话窗口裁剪；没有会话时传 null 走全屏
    const session = agent && !req.body?.fullScreen ? await appResolver.ensure(agent, { autoLaunch: false }) : null;
    const region = req.body?.fullScreen ? null : (session?.region || null);
    const frame = await desktopService.captureFrame(maxEdge, region);
    if (!frame) {
      res.json({ ok: false, error: '截图失败：桌面不可用或权限未授予' });
      return;
    }
    res.json({ ok: true, frame });
  }));

  app.get('/api/desktop/windows', asyncRoute(async (_req, res) => {
    res.json({ ok: true, windows: await desktopService.listWindows() });
  }));

  /** 从当前已打开的应用里选择：返回窗口标题去重后的候选列表 */
  app.get('/api/desktop/apps', asyncRoute(async (_req, res) => {
    const windows = await desktopService.listWindows();
    const seen = new Set<string>();
    const apps: Array<{ title: string; count: number; left: number; top: number; width: number; height: number }> = [];
    for (const w of windows) {
      const title = String(w.title || '').trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      apps.push({ title: w.title, count: 1, left: w.left, top: w.top, width: w.width, height: w.height });
    }
    res.json({ ok: true, apps });
  }));

  /** 运行中的应用进程（pid / bundleId / path），供选择 Agent 指向哪个应用 */
  app.get('/api/desktop/running-apps', asyncRoute(async (_req, res) => {
    res.json({ ok: true, apps: await appResolver.listApps() });
  }));

  /** 已安装应用（Agent 配置用稳定身份） */
  app.get('/api/desktop/installed-apps', asyncRoute(async (_req, res) => {
    res.json({ ok: true, apps: await appResolver.listInstalledApps() });
  }));

  /** 从路径解析应用身份（原生文件选择器选中后调用） */
  app.post('/api/desktop/app-identity', asyncRoute(async (req, res) => {
    const target = String(req.body?.path || '').trim();
    if (!target) { res.status(400).json({ ok: false, error: '缺少应用路径' }); return; }
    res.json({ ok: true, app: await appResolver.identityFromPath(target) });
  }));

  /** 当前 Agent 指向的应用会话状态 */
  app.get('/api/agents/:id/app', asyncRoute(async (req, res) => {
    const agent = agentRegistry.get(String(req.params.id));
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    res.json({ ok: true, status: await appResolver.status(agent) });
  }));

  /** 启动并指向应用；也可直接设置身份（app: { bundleId | name | path }） */
  app.post('/api/agents/:id/app/start', asyncRoute(async (req, res) => {
    const agent = agentRegistry.get(String(req.params.id));
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    const patch: Record<string, unknown> = {};
    if (req.body?.app) patch.app = req.body.app;
    if (req.body?.launchPath !== undefined) patch.launchPath = String(req.body.launchPath || '').trim() || undefined;
    if (req.body?.focus !== undefined) patch.focus = req.body.focus;
    const target = Object.keys(patch).length ? (agentRegistry.update(agent.id, patch) || agent) : agent;
    const session = await appResolver.ensure(target, { autoLaunch: true });
    res.json({
      ok: !!session,
      status: await appResolver.status(target),
      detail: session ? `已启动并指向 ${session.name}（PID ${session.pid}）` : '未能启动或识别目标应用',
    });
  }));

  /** 停止由本 Agent 启动的实例（不停止用户自己打开的应用） */
  app.post('/api/agents/:id/app/stop', asyncRoute(async (req, res) => {
    const agent = agentRegistry.get(String(req.params.id));
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    const result = await appResolver.stop(agent);
    res.json(result);
  }));

  /** 重启并重新指向新实例 */
  app.post('/api/agents/:id/app/restart', asyncRoute(async (req, res) => {
    const agent = agentRegistry.get(String(req.params.id));
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    res.json(await appResolver.restart(agent));
  }));

  /** 解除指向（不退出应用） */
  app.delete('/api/agents/:id/app', (req, res) => {
    appResolver.release(String(req.params.id));
    res.json({ ok: true });
  });

  /** 兼容旧入口：启动并指向 */
  app.post('/api/agents/:id/launch', asyncRoute(async (req, res) => {
    const agent = agentRegistry.get(String(req.params.id));
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    const target = String(req.body?.launchPath || '').trim();
    const next = target ? (agentRegistry.update(agent.id, { launchPath: target }) || agent) : agent;
    const session = await appResolver.ensure(next, { autoLaunch: true });
    res.json({ ok: !!session, detail: session ? `已启动并指向 ${session.name}（PID ${session.pid}）` : '未能启动或识别目标应用' });
  }));

  // ---- 配置 ----
  app.get('/api/config', (_req, res) => {
    res.json({ ok: true, config: configService.publicConfig() });
  });

  app.patch('/api/config', (req, res) => {
    const config = configService.update(req.body || {});
    res.json({ ok: true, config: configService.publicConfig(), allowInput: config.allowInput });
  });

  // ---- 应用 Agent CRUD ----
  app.get('/api/agents', (_req, res) => {
    const agents = agentRegistry.list().map((agent) => ({
      ...agent,
      running: aiService.isRunning(agent.id),
      taskCount: workspaceService.getTasks(agent.id).tasks.length,
      messageCount: workspaceService.getConversation(agent.id).messages.filter((m) => m.display).length,
      memoryCount: (() => {
        const memory = workspaceService.getMemory(agent.id);
        return memory.workflows.length + memory.facts.length;
      })(),
    }));
    res.json({ ok: true, agents });
  });

  app.post('/api/agents', (req, res) => {
    const { name } = req.body || {};
    if (!name || !String(name).trim()) {
      res.status(400).json({ ok: false, error: '应用名称不能为空' });
      return;
    }
    const agent = agentRegistry.create(req.body);
    res.json({ ok: true, agent });
  });

  app.get('/api/agents/:id', (req, res) => {
    const agent = agentRegistry.get(req.params.id);
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    res.json({ ok: true, agent });
  });

  app.patch('/api/agents/:id', (req, res) => {
    const agent = agentRegistry.update(req.params.id, req.body || {});
    if (!agent) { res.status(404).json({ ok: false, error: 'Agent 不存在' }); return; }
    res.json({ ok: true, agent });
  });

  app.delete('/api/agents/:id', (req, res) => {
    if (aiService.isRunning(req.params.id)) {
      res.status(409).json({ ok: false, error: '该 Agent 正在运行，请先停止' });
      return;
    }
    const removed = agentRegistry.remove(req.params.id);
    if (removed) workspaceService.removeAgent(req.params.id);
    res.json({ ok: removed });
  });

  // ---- 每个 Agent 独立的对话 / 任务 / 记忆 ----
  app.get('/api/agents/:id/conversation', (req, res) => {
    res.json({ ok: true, ...workspaceService.getConversation(req.params.id) });
  });

  app.delete('/api/agents/:id/conversation', (req, res) => {
    workspaceService.clearConversation(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/agents/:id/tasks', (req, res) => {
    res.json({ ok: true, ...workspaceService.getTasks(req.params.id) });
  });

  app.post('/api/agents/:id/tasks', (req, res) => {
    const { title, goal, steps } = req.body || {};
    if (!goal) { res.status(400).json({ ok: false, error: '任务目标不能为空' }); return; }
    const task = workspaceService.createTask(req.params.id, { title, goal, steps });
    broadcast({ type: 'task_update', agentId: req.params.id, at: Date.now(), data: { task } });
    res.json({ ok: true, task });
  });

  app.patch('/api/agents/:id/tasks/:taskId', (req, res) => {
    const task = workspaceService.updateTask(req.params.id, req.params.taskId, req.body || {});
    if (!task) { res.status(404).json({ ok: false, error: '任务不存在' }); return; }
    broadcast({ type: 'task_update', agentId: req.params.id, at: Date.now(), data: { task } });
    res.json({ ok: true, task });
  });

  app.delete('/api/agents/:id/tasks/:taskId', (req, res) => {
    res.json({ ok: workspaceService.deleteTask(req.params.id, req.params.taskId) });
  });

  app.get('/api/agents/:id/memory', (req, res) => {
    res.json({ ok: true, ...workspaceService.getMemory(req.params.id) });
  });

  app.post('/api/agents/:id/memory/workflows', (req, res) => {
    const { goal, steps, hints } = req.body || {};
    if (!goal || !Array.isArray(steps)) {
      res.status(400).json({ ok: false, error: 'goal 与 steps 不能为空' });
      return;
    }
    const entry = workspaceService.rememberWorkflow(req.params.id, { goal, steps, hints });
    res.json({ ok: true, entry });
  });

  app.delete('/api/agents/:id/memory/workflows/:workflowId', (req, res) => {
    res.json({ ok: workspaceService.forgetWorkflow(req.params.id, req.params.workflowId) });
  });

  app.post('/api/agents/:id/memory/facts', (req, res) => {
    const { content } = req.body || {};
    if (!content) { res.status(400).json({ ok: false, error: '内容不能为空' }); return; }
    const entry = workspaceService.rememberFact(req.params.id, req.body);
    res.json({ ok: true, entry });
  });

  app.delete('/api/agents/:id/memory/facts/:factId', (req, res) => {
    res.json({ ok: workspaceService.forgetFact(req.params.id, req.params.factId) });
  });

  // ---- 运行控制 ----
  app.post('/api/agents/:id/chat', asyncRoute(async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) { res.status(400).json({ ok: false, error: '消息不能为空' }); return; }
    const result = await aiService.run(String(req.params.id), text, broadcast);
    res.json({ ok: result.ok, error: result.error, runId: result.runId });
  }));

  app.post('/api/agents/:id/stop', (req, res) => {
    const agentId = String(req.params.id);
    const stopped = aiService.stop(agentId);
    // 即使后端已经没有运行态，也强制广播 run_end，避免 UI 因漏事件一直卡在「运行中」。
    broadcast({ type: 'run_end', agentId, at: Date.now(), data: { ok: false, cancelled: true, forced: !stopped } });
    res.json({ ok: stopped, stopped });
  });

  app.get('/api/status', (_req, res) => {
    res.json({ ok: true, running: aiService.runningAgentIds, uptime: process.uptime() });
  });

  // ---- MCP 会话桥接：只作用于当前添加的应用 Agent，不接受 agentId 参数 ----
  app.post('/api/mcp/bind', (req, res) => {
    try {
      const info = mcpBridgeService.bind(String(req.body?.agentId || ''));
      res.json({ ok: true, agent: info });
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.post('/api/mcp/unbind', (_req, res) => {
    res.json({ ok: true, detached: mcpBridgeService.unbind() });
  });

  app.get('/api/mcp/status', (_req, res) => {
    res.json({ ok: true, agent: mcpBridgeService.status() });
  });

  app.post('/api/mcp/tool', asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '');
    const args = req.body?.arguments && typeof req.body.arguments === 'object' && !Array.isArray(req.body.arguments)
      ? req.body.arguments
      : {};
    try {
      const result = await mcpBridgeService.callTool(name, args);
      res.json({ ok: !result.error, ...result });
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  }));

  // ---- 静态前端（生产） ----
  app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'API 不存在' }));
  const publicDir = path.resolve(__dirname, '../public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    // Express 5 不再支持 '*' 通配，使用中间件兜底返回 SPA 入口
    app.use((_req, res) => res.sendFile(path.join(publicDir, 'index.html')));
  }

  return app;
}

export function startServer(port = PORT): http.Server {
  const app = createApp();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    // 不从 Host 头解析 URL（恶意 Host 会让 new URL 抛错并崩溃进程）
    const pathname = (request.url || '/').split('?')[0];
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    // WebSocket 不受 CORS 限制：校验 Origin，阻止恶意网页连接本地服务读取对话/剪贴板事件
    const origin = String(request.headers.origin || '');
    const allowedOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ]);
    if (origin && !allowedOrigins.has(origin)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wsClients.add(ws);
      ws.on('close', () => wsClients.delete(ws));
      ws.on('error', () => wsClients.delete(ws));
      ws.send(JSON.stringify({ type: 'ready', at: Date.now() }));
    });
  });

  // 服务启动时把上次异常中断的任务标记为失败
  for (const agent of agentRegistry.list()) workspaceService.markStaleTasksFailed(agent.id);

  server.listen(port, HOST, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    // MCP 只连回环地址；即使 HOST 配成其它网卡，也不把外部地址写进发现文件。
    mcpBridgeService.setBaseUrl(`http://127.0.0.1:${actualPort}`);
    console.log(`[VisAgent] server listening on http://${HOST}:${actualPort}`);
  });
  return server;
}

if (require.main === module) {
  startServer();
}
