<template>
  <div class="app-shell">
    <AgentSidebar
      :agents="agents"
      :selected-id="selectedId"
      @select="selectAgent"
      @create="openCreateModal"
      @edit="editAgentById"
      @settings="activeTab = 'settings'"
      @refresh="loadAgents"
    />

    <main class="main">
      <div class="topbar">
        <h1>{{ selectedAgent?.emoji || '👁' }} {{ selectedAgent?.name || '选择一个应用 Agent' }}</h1>
        <span v-if="selectedAgent?.focus?.target" class="muted" style="font-size: 12px">聚焦目标：{{ selectedAgent.focus.target }}</span>
        <div class="spacer"></div>
        <span class="muted" style="font-size: 12px">
          <span class="status-dot" :class="{ bad: capabilities && !capabilities.available }"></span>
          {{ capabilities?.available ? '桌面就绪' : '桌面不可用' }}
        </span>
        <template v-if="selectedAgent">
          <span class="muted" style="font-size: 12px" :class="{ bad: !appStatus?.running }" :title="appStatus?.message || ''">{{ appStatusText }}</span>
          <button class="btn small" :disabled="appBusy" title="启动并指向应用" @click="startApp">启动</button>
          <button class="btn small" :disabled="appBusy || !appStatus?.session?.launchedByUs" title="停止由本 Agent 启动的实例" @click="stopApp">停止</button>
          <button class="btn small" :disabled="appBusy || !selectedAgent.launchPath" title="重启并重新指向新实例" @click="restartApp">重启</button>
          <button v-if="appStatus?.session" class="btn small" :disabled="appBusy" title="解除指向，不退出应用" @click="unbindApp">解除指向</button>
        </template>
        <button v-if="selectedAgent" class="btn small" @click="openEditModal">编辑</button>
        <button v-if="selectedAgent" class="btn small danger" @click="deleteAgent">删除</button>
      </div>

      <div class="tabs">
        <button class="tab" :class="{ active: activeTab === 'chat' }" @click="activeTab = 'chat'">对话</button>
        <button class="tab" :class="{ active: activeTab === 'tasks' }" @click="activeTab = 'tasks'">任务 {{ tasks.length ? `(${tasks.length})` : '' }}</button>
        <button class="tab" :class="{ active: activeTab === 'memory' }" @click="activeTab = 'memory'">记忆</button>
        <button class="tab" :class="{ active: activeTab === 'desktop' }" @click="activeTab = 'desktop'">桌面预览</button>
        <button class="tab" :class="{ active: activeTab === 'settings' }" @click="activeTab = 'settings'">设置</button>
      </div>

      <div class="tab-content">
        <template v-if="!selectedAgent">
          <div class="empty" style="margin: auto">请先在左侧新建或选择一个应用 Agent</div>
        </template>
        <template v-else>
          <div v-if="activeTab === 'chat'" class="panel" style="flex-direction: row">
            <ChatPanel
              :messages="messages"
              :running="running"
              @send="sendMessage"
              @stop="stopAgent"
            />
            <DesktopPreview
              :frame="frame"
              :capabilities="capabilities"
              :controlled="controlled"
              :notice="previewNotice"
              @refresh="loadDesktop"
              @permissions="checkPermissions"
              @input="manualInput"
              @toggle-control="toggleControl"
            />
          </div>
          <TaskPanel v-show="activeTab === 'tasks'" :tasks="tasks" @update="updateTask" @delete="deleteTask" />
          <MemoryPanel
            v-show="activeTab === 'memory'"
            :memory="memory"
            @add-workflow="addWorkflow"
            @delete-workflow="deleteWorkflow"
            @add-fact="addFact"
            @delete-fact="deleteFact"
          />
          <div v-if="activeTab === 'desktop'" class="panel">
            <DesktopPreview
              :frame="frame"
              :capabilities="capabilities"
              :controlled="controlled"
              :notice="previewNotice"
              @refresh="loadDesktop"
              @permissions="checkPermissions"
              @input="manualInput"
              @toggle-control="toggleControl"
            />
          </div>
          <SettingsPanel
            v-show="activeTab === 'settings'"
            :config="config"
            @update="patchConfig"
            @save="saveConfig"
          />
        </template>
      </div>
    </main>

    <!-- 新建 / 编辑应用 Agent -->
    <div v-if="showAgentModal || showEditModal" class="modal-mask" @click.self="showAgentModal = showEditModal = false">
      <div class="modal wide">
        <h2>{{ showEditModal ? '编辑应用 Agent' : '新建应用 Agent' }}</h2>
        <div class="field">
          <label>名称 *</label>
          <input v-model="agentForm.name" placeholder="例如：微信、Chrome、企业微信" />
        </div>
        <div class="field">
          <label>图标（emoji）</label>
          <input v-model="agentForm.emoji" placeholder="🖥️" />
        </div>
        <div class="field">
          <label>分类</label>
          <input v-model="agentForm.category" placeholder="浏览器 / IM / IDE / 财务系统…" />
        </div>
        <div class="field">
          <label>说明</label>
          <input v-model="agentForm.description" placeholder="这个应用用来做什么" />
        </div>
        <div class="field">
          <label>目标应用</label>
          <input v-model="appSearch" placeholder="搜索已安装 / 运行中的应用…" style="margin-bottom: 6px" />
          <select :value="selectedAppKey" @change="pickApp(($event.target as HTMLSelectElement).value)" style="width: 100%">
            <option value="">— 选择应用 —</option>
            <optgroup label="已安装">
              <option v-for="app in filteredInstalledApps" :key="'i:' + app.path" :value="'i:' + app.path">
                {{ app.name }}{{ app.bundleId ? ` · ${app.bundleId}` : '' }}
              </option>
            </optgroup>
            <optgroup label="运行中">
              <option v-for="app in filteredRunningApps" :key="'r:' + (app.path || app.pid)" :value="'r:' + (app.path || app.pid)">
                {{ app.name }}（PID {{ app.pid }}）
              </option>
            </optgroup>
          </select>
          <div class="picker" style="margin-top: 6px">
            <button class="btn small" @click="loadAppChoices">刷新列表</button>
            <button class="btn small" @click="browseExecutable">浏览可执行文件…</button>
          </div>
          <div class="field-hint">选择后自动填入应用身份与启动路径；「浏览」在桌面客户端会打开系统文件选择器（浏览器模式请直接填写下方路径）。</div>
        </div>
        <div class="field">
          <label>应用身份（bundle id / 名称 / 路径，至少一项）</label>
          <input v-model="agentForm.bundleId" placeholder="macOS bundle id，如 com.tencent.WeChat" />
          <input v-model="agentForm.appName" placeholder="应用名 / 进程名，如 微信、WeChat" style="margin-top: 6px" />
          <input v-model="agentForm.appPath" placeholder="可执行文件或 .app 路径" style="margin-top: 6px" />
        </div>
        <div class="field">
          <label>应用启动路径（可选）</label>
          <input v-model="agentForm.launchPath" placeholder="例如：/Applications/WeChat.app 或 C:\\Program Files\\App\\app.exe" />
          <div class="field-hint">配置后 Agent 运行前会自动启动并指向该应用；未配置则只指向已打开的应用。</div>
        </div>
        <div class="modal-actions">
          <button class="btn" @click="showAgentModal = showEditModal = false">取消</button>
          <button class="btn primary" :disabled="!agentForm.name.trim()" @click="saveAgent">{{ showEditModal ? '保存' : '创建' }}</button>
        </div>
      </div>
    </div>

    <div v-if="toast" class="toast">{{ toast }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { api, connectEvents } from './api';
import AgentSidebar from './components/AgentSidebar.vue';
import ChatPanel from './components/ChatPanel.vue';
import TaskPanel from './components/TaskPanel.vue';
import MemoryPanel from './components/MemoryPanel.vue';
import DesktopPreview from './components/DesktopPreview.vue';
import SettingsPanel from './components/SettingsPanel.vue';

const agents = ref<any[]>([]);
const selectedId = ref('');
const activeTab = ref('chat');
const config = ref<any>(null);
const capabilities = ref<any>(null);
const frame = ref<any>(null);
const controlled = ref(false);
const appStatus = ref<any>(null);
const appBusy = ref(false);
const runningApps = ref<any[]>([]);
const installedApps = ref<any[]>([]);
const appSearch = ref('');
const selectedAppKey = ref('');
const messages = ref<any[]>([]);
const tasks = ref<any[]>([]);
const memory = ref<any>({ workflows: [], facts: [] });
const runningAgents = ref<Set<string>>(new Set());
const running = computed(() => runningAgents.value.has(selectedId.value));
const appStatusText = computed(() => appStatus.value?.message || '应用状态未知');
/** 会话存在才抓屏；无窗口的会话由后端退化为全屏截图 */
const appCanPreview = computed(() => !!appStatus.value?.running);
const previewNotice = computed(() => {
  if (!appStatus.value) return '正在检测应用状态…';
  if (appStatus.value.running) return '';
  return appStatus.value.message || '当前应用未启动，点顶部「启动」后开始预览';
});
const showAgentModal = ref(false);
const showEditModal = ref(false);
const toast = ref('');
const agentForm = reactive({ name: '', emoji: '🖥️', category: '', description: '', bundleId: '', appName: '', appPath: '', launchPath: '' });
const configPatch = reactive<any>({});

const selectedAgent = computed(() => agents.value.find((a) => a.id === selectedId.value));

function notify(message: string) {
  toast.value = message;
  setTimeout(() => { if (toast.value === message) toast.value = ''; }, 3000);
}

async function loadAgents() {
  try {
    const data = await api.agents();
    agents.value = data.agents;
    if (!selectedId.value || !agents.value.some((a) => a.id === selectedId.value)) {
      selectedId.value = agents.value[0]?.id || '';
    }
    for (const a of agents.value as any[]) {
      if (a.running) runningAgents.value.add(a.id);
      else runningAgents.value.delete(a.id);
    }
  } catch (err: any) { notify(err.message); }
}

async function selectAgent(id: string) {
  selectedId.value = id;
  activeTab.value = 'chat';
  frame.value = null;
  await loadAppStatus();
  await Promise.all([loadAgentData(), loadDesktop()]);
}

async function loadAgentData() {
  if (!selectedId.value) { messages.value = []; tasks.value = []; memory.value = { workflows: [], facts: [] }; return; }
  try {
    const [conversation, taskData, memoryData] = await Promise.all([
      api.conversation(selectedId.value), api.tasks(selectedId.value), api.memory(selectedId.value),
    ]);
    messages.value = conversation.messages || [];
    tasks.value = taskData.tasks || [];
    memory.value = memoryData;
  } catch (err: any) { notify(err.message); }
}

async function loadConfig() {
  try { config.value = (await api.config()).config; } catch (err: any) { notify(err.message); }
}

async function loadDesktop() {
  try {
    capabilities.value = (await api.capabilities()).capabilities;
    if (capabilities.value?.available && appCanPreview.value) {
      // 传入当前 Agent，预览只显示该应用窗口范围，而不是整屏
      const data = await api.screenshot(config.value?.maxImageEdge || 1600, selectedId.value || undefined);
      if (data.ok) frame.value = data.frame;
    } else {
      // 应用未启动 / 未绑定时不抓屏，也不保留上一张可能属于别的应用的图
      frame.value = null;
    }
  } catch (err: any) { notify(err.message); }
}

async function loadAppStatus() {
  if (!selectedId.value) { appStatus.value = null; frame.value = null; return; }
  try {
    const data = await api.appStatus(selectedId.value);
    if (!data.ok) return;
    const wasRunning = !!appStatus.value?.running;
    appStatus.value = data.status;
    if (wasRunning && !data.status.running) frame.value = null;
  } catch { /* 状态轮询失败不影响对话 */ }
}

async function refreshAfterAppAction(detail?: string) {
  if (detail) notify(detail);
  await loadAgents();
  await loadAppStatus();
  await loadDesktop();
}

async function startApp() {
  if (!selectedId.value || appBusy.value) return;
  appBusy.value = true;
  try {
    const result = await api.startApp(selectedId.value);
    await refreshAfterAppAction(result.ok ? `已启动并绑定 ${result.status?.binding?.name || '应用'}` : result.error);
  } catch (err: any) { notify(err.message); }
  finally { appBusy.value = false; }
}

async function stopApp() {
  if (!selectedId.value || appBusy.value) return;
  const name = appStatus.value?.binding?.name || '应用';
  if (!confirm(`确定停止「${name}」吗？未保存的内容可能丢失。`)) return;
  appBusy.value = true;
  try {
    const result = await api.stopApp(selectedId.value);
    await refreshAfterAppAction(result.ok ? result.detail : result.error);
  } catch (err: any) { notify(err.message); }
  finally { appBusy.value = false; }
}

async function restartApp() {
  if (!selectedId.value || appBusy.value) return;
  if (!confirm('确定重启当前绑定应用吗？未保存的内容可能丢失。')) return;
  appBusy.value = true;
  try {
    const result = await api.restartApp(selectedId.value);
    await refreshAfterAppAction(result.ok ? result.detail : result.error);
  } catch (err: any) { notify(err.message); }
  finally { appBusy.value = false; }
}

async function unbindApp() {
  if (!selectedId.value || appBusy.value) return;
  appBusy.value = true;
  try {
    await api.unbindApp(selectedId.value);
    await refreshAfterAppAction('已解除应用绑定');
  } catch (err: any) { notify(err.message); }
  finally { appBusy.value = false; }
}

const filteredInstalledApps = computed(() => {
  const q = appSearch.value.trim().toLowerCase();
  return installedApps.value
    .filter((a) => !q || a.name.toLowerCase().includes(q) || (a.bundleId || '').toLowerCase().includes(q) || (a.path || '').toLowerCase().includes(q))
    .slice(0, 120);
});
const filteredRunningApps = computed(() => {
  const q = appSearch.value.trim().toLowerCase();
  return runningApps.value
    .filter((a) => !q || a.name.toLowerCase().includes(q) || (a.bundleId || '').toLowerCase().includes(q) || String(a.pid).includes(q))
    .slice(0, 80);
});

async function loadAppChoices() {
  try {
    const [installed, running] = await Promise.all([api.installedApps(), api.runningApps()]);
    installedApps.value = installed.apps || [];
    runningApps.value = running.apps || [];
  } catch (err: any) { notify(err.message); }
}

function fillAppIdentity(app: { name?: string; bundleId?: string; path?: string }) {
  agentForm.bundleId = app.bundleId || '';
  agentForm.appName = app.name || '';
  agentForm.appPath = app.path || '';
  if (!agentForm.name.trim() && app.name) agentForm.name = app.name;
  if (!agentForm.launchPath.trim() && app.path) agentForm.launchPath = app.path;
}

function pickApp(key: string) {
  selectedAppKey.value = key;
  if (!key) return;
  if (key.startsWith('i:')) {
    const app = installedApps.value.find((a) => a.path === key.slice(2));
    if (app) fillAppIdentity(app);
  } else if (key.startsWith('r:')) {
    const value = key.slice(2);
    const app = runningApps.value.find((a) => String(a.path || a.pid) === value);
    if (app) fillAppIdentity(app);
  }
}

async function browseExecutable() {
  const electronAPI = (window as any).electronAPI;
  if (!electronAPI?.isElectron) {
    notify('浏览器模式无法调用系统文件选择器，请直接填写下方路径；桌面客户端可点此按钮浏览。');
    return;
  }
  try {
    const picked = await electronAPI.pickExecutable();
    if (!picked) return;
    const result = await api.appIdentityFromPath(picked);
    if (result.ok) {
      fillAppIdentity(result.app);
      selectedAppKey.value = '';
      notify(`已选择 ${result.app.name}`);
    }
  } catch (err: any) { notify(err.message); }
}

async function checkPermissions() {
  try {
    const result = await api.permissions();
    notify(result.reason || `屏幕录制：${result.screen}，辅助功能：${result.accessibility}`);
  } catch (err: any) { notify(err.message); }
}

function openCreateModal() {
  Object.assign(agentForm, { name: '', emoji: '🖥️', category: '', description: '', bundleId: '', appName: '', appPath: '', launchPath: '' });
  selectedAppKey.value = '';
  void loadAppChoices();
  showAgentModal.value = true;
}

function editAgentById(id: string) {
  const agent = agents.value.find((a) => a.id === id);
  if (!agent) return;
  selectedId.value = id;
  selectedAppKey.value = '';
  void loadAppChoices();
  Object.assign(agentForm, {
    name: agent.name || '',
    emoji: agent.emoji || '🖥️',
    category: agent.category || '',
    description: agent.description || '',
    bundleId: agent.app?.bundleId || '',
    appName: agent.app?.name || agent.focus?.target || '',
    appPath: agent.app?.path || '',
    launchPath: agent.launchPath || '',
  });
  showEditModal.value = true;
}

function openEditModal() {
  if (selectedAgent.value) editAgentById(selectedAgent.value.id);
}

async function saveAgent() {
  const app = {
    bundleId: agentForm.bundleId.trim() || undefined,
    name: agentForm.appName.trim() || undefined,
    path: agentForm.appPath.trim() || undefined,
  };
  const payload = {
    name: agentForm.name,
    emoji: agentForm.emoji || '🖥️',
    category: agentForm.category,
    description: agentForm.description,
    app,
    focus: app.name ? { target: app.name, match: 'name' } : undefined,
    launchPath: agentForm.launchPath.trim() || undefined,
  };
  try {
    if (showEditModal.value && selectedId.value) await api.updateAgent(selectedId.value, payload);
    else await api.createAgent(payload);
    showAgentModal.value = false;
    showEditModal.value = false;
    Object.assign(agentForm, { name: '', emoji: '🖥️', category: '', description: '', bundleId: '', appName: '', appPath: '', launchPath: '' });
    await loadAgents();
  } catch (err: any) { notify(err.message); }
}

async function deleteAgent() {
  if (!selectedAgent.value || !confirm(`确定删除应用 Agent「${selectedAgent.value.name}」及其所有对话、任务和记忆？`)) return;
  try {
    await api.deleteAgent(selectedAgent.value.id);
    selectedId.value = '';
    await loadAgents();
    await loadAgentData();
  } catch (err: any) { notify(err.message); }
}

async function sendMessage(text: string) {
  if (!selectedId.value) return;
  const agentId = selectedId.value;
  runningAgents.value.add(agentId);
  runningAgents.value = new Set(runningAgents.value);
  try {
    const result = await api.chat(agentId, text);
    if (result?.ok === false) notify(result.error || '运行失败');
    else await loadAgentData();
    await loadAgents();
  } catch (err: any) { notify(err.message); }
  runningAgents.value.delete(agentId);
  runningAgents.value = new Set(runningAgents.value);
}

async function stopAgent() {
  if (!selectedId.value) return;
  const agentId = selectedId.value;
  // 先解除本地运行态：即使后端已经结束或请求失败，用户也不该被卡在「停止」按钮上。
  runningAgents.value.delete(agentId);
  runningAgents.value = new Set(runningAgents.value);
  try {
    await api.stop(agentId);
    notify('已请求停止');
  } catch (err: any) { notify(err.message); }
  await loadAgents();
}

async function updateTask(taskId: string, patch: any) {
  try { await api.updateTask(selectedId.value, taskId, patch); await loadAgentData(); } catch (err: any) { notify(err.message); }
}

async function deleteTask(taskId: string) {
  try { await api.deleteTask(selectedId.value, taskId); await loadAgentData(); } catch (err: any) { notify(err.message); }
}

async function addWorkflow(payload: any) {
  try { await api.addWorkflow(selectedId.value, payload); await loadAgentData(); } catch (err: any) { notify(err.message); }
}
async function deleteWorkflow(id: string) {
  try { await api.deleteWorkflow(selectedId.value, id); await loadAgentData(); } catch (err: any) { notify(err.message); }
}
async function addFact(payload: any) {
  try { await api.addFact(selectedId.value, payload); await loadAgentData(); } catch (err: any) { notify(err.message); }
}
async function deleteFact(id: string) {
  try { await api.deleteFact(selectedId.value, id); await loadAgentData(); } catch (err: any) { notify(err.message); }
}

function patchConfig(patch: any) {
  if (patch.ai) Object.assign(configPatch, { ai: { ...(configPatch.ai || {}), ...patch.ai } });
  else Object.assign(configPatch, patch);
  config.value = {
    ...config.value,
    ...(patch.ai ? {} : patch),
    ai: patch.ai ? { ...config.value.ai, ...patch.ai } : config.value.ai,
  };
}

async function saveConfig(patch: any) {
  const merged = { ...configPatch, ...patch, ai: { ...(configPatch.ai || {}), ...(patch?.ai || {}) } };
  try {
    await api.updateConfig(merged);
    Object.keys(configPatch).forEach((key) => delete configPatch[key]);
    await loadConfig();
    notify('设置已保存');
  } catch (err: any) { notify(err.message); }
}

async function manualInput(payload: any) {
  try { await api.input(payload); } catch (err: any) { notify(err.message); }
}

/** 手动控制桌面：Electron 下先最小化窗口，避免抓屏递归镜像 */
async function toggleControl() {
  const next = !controlled.value;
  const electronAPI = (window as any).electronAPI;
  if (electronAPI?.isElectron) {
    try {
      if (next) await electronAPI.beginControl();
      else await electronAPI.endControl();
    } catch (err: any) { notify(err.message); }
  }
  controlled.value = next;
}

let unsubscribeEvents: (() => void) | null = null;
let screenshotTimer: number | null = null;
let appStatusTimer: number | null = null;

onMounted(async () => {
  const electronAPI = (window as any).electronAPI;
  electronAPI?.onControlExit?.(() => { controlled.value = false; });
  await loadConfig();
  await loadAgents();
  await loadAgentData();
  await loadAppStatus();
  await loadDesktop();
  unsubscribeEvents = connectEvents((event) => {
    // 运行态按 Agent 维护，切换 Agent 时不会被其它 Agent 的事件污染
    if (event.type === 'run_start') runningAgents.value.add(event.agentId);
    else if (event.type === 'run_end') {
      runningAgents.value.delete(event.agentId);
      void loadAgents();
    }
    if (event.agentId !== selectedId.value) return;
    if (event.type === 'message' && event.data?.message) {
      const message = event.data.message as any;
      if (!messages.value.some((m) => m.id === message.id)) messages.value.push(message);
    } else if (event.type === 'tool_result' || event.type === 'task_update' || event.type === 'memory_update') {
      void loadAgentData();
    }
  }, () => { void loadAgents(); });
  screenshotTimer = window.setInterval(() => {
    if (appCanPreview.value && (activeTab.value === 'chat' || activeTab.value === 'desktop') && capabilities.value?.available) {
      void api.screenshot(config.value?.maxImageEdge || 1600, selectedId.value)
        .then((data) => { if (data.ok) frame.value = data.frame; })
        .catch(() => {});
    }
  }, 3000);
  appStatusTimer = window.setInterval(() => {
    if (selectedId.value && !appBusy.value) void loadAppStatus();
  }, 5000);
});

onUnmounted(() => {
  unsubscribeEvents?.();
  if (screenshotTimer) clearInterval(screenshotTimer);
  if (appStatusTimer) clearInterval(appStatusTimer);
});
</script>
