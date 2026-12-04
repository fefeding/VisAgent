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
        <button v-if="selectedAgent?.launchPath" class="btn small" title="按配置路径启动应用" @click="launchSelected">启动应用</button>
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
          <label>前台聚焦目标（可选）</label>
          <input v-model="agentForm.focusTarget" placeholder="macOS 应用名 / bundle id；Windows 进程名或窗口标题；Linux wmctrl 名称" />
        </div>
        <div class="field">
          <label>聚焦匹配方式</label>
          <select v-model="agentForm.focusMatch">
            <option value="name">应用名 / 窗口名</option>
            <option value="bundle">macOS bundle id</option>
            <option value="title">窗口标题</option>
            <option value="process">进程名</option>
          </select>
        </div>
        <div class="field">
          <label>窗口标题关键词（截图范围，逗号分隔）</label>
          <input v-model="agentForm.windowTitles" placeholder="留空则用聚焦目标匹配；多个主窗口/子界面标题用逗号分隔，如：微信,文件传输助手" />
          <div class="field-hint">AI 截图只覆盖这些窗口的最小范围，而不是整屏。</div>
        </div>
        <div class="field">
          <label>从当前已打开的应用选择</label>
          <div class="picker">
            <select v-model="selectedOpenApp">
              <option value="">— 选择一个已打开的窗口 —</option>
              <option v-for="app in openApps" :key="app.title" :value="app.title">{{ app.title }} ({{ app.width }}×{{ app.height }})</option>
            </select>
            <button class="btn small" @click="loadOpenApps">刷新</button>
          </div>
          <div class="field-hint">选择后自动填入「聚焦目标」和「窗口标题关键词」，截图范围即该应用窗口。</div>
        </div>
        <div class="field">
          <label>应用启动路径（可选）</label>
          <input v-model="agentForm.launchPath" placeholder="例如：/Applications/WeChat.app 或 C:\\Program Files\\App\\app.exe" />
          <label class="toggle" style="margin-top: 8px">
            <input v-model="agentForm.autoLaunch" type="checkbox" /> 每次对话前自动启动并聚焦该应用
          </label>
          <div class="field-hint">不填则只操作已打开的应用；应用未启动时 AI 会提示需要手动打开。</div>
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
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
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
const messages = ref<any[]>([]);
const tasks = ref<any[]>([]);
const memory = ref<any>({ workflows: [], facts: [] });
const runningAgents = ref<Set<string>>(new Set());
const running = computed(() => runningAgents.value.has(selectedId.value));
const showAgentModal = ref(false);
const showEditModal = ref(false);
const toast = ref('');
const agentForm = reactive({ name: '', emoji: '🖥️', category: '', description: '', focusTarget: '', focusMatch: 'name', windowTitles: '', launchPath: '', autoLaunch: false });
const openApps = ref<any[]>([]);
const selectedOpenApp = ref('');
watch(selectedOpenApp, (title) => {
  if (!title) return;
  agentForm.focusTarget = title;
  agentForm.windowTitles = title;
  if (!agentForm.name.trim()) agentForm.name = title;
});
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
    if (capabilities.value?.available) {
      // 传入当前 Agent，预览只显示该应用窗口范围，而不是整屏
      const data = await api.screenshot(config.value?.maxImageEdge || 1600, selectedId.value || undefined);
      if (data.ok) frame.value = data.frame;
    }
  } catch (err: any) { notify(err.message); }
}

async function checkPermissions() {
  try {
    const result = await api.permissions();
    notify(result.reason || `屏幕录制：${result.screen}，辅助功能：${result.accessibility}`);
  } catch (err: any) { notify(err.message); }
}

async function loadOpenApps() {
  try { openApps.value = (await api.openApps()).apps || []; } catch (err: any) { notify(err.message); }
}

function openCreateModal() {
  Object.assign(agentForm, { name: '', emoji: '🖥️', category: '', description: '', focusTarget: '', focusMatch: 'name', windowTitles: '', launchPath: '', autoLaunch: false });
  selectedOpenApp.value = '';
  void loadOpenApps();
  showAgentModal.value = true;
}

function editAgentById(id: string) {
  const agent = agents.value.find((a) => a.id === id);
  if (!agent) return;
  selectedId.value = id;
  selectedOpenApp.value = '';
  void loadOpenApps();
  Object.assign(agentForm, {
    name: agent.name || '',
    emoji: agent.emoji || '🖥️',
    category: agent.category || '',
    description: agent.description || '',
    focusTarget: agent.focus?.target || '',
    focusMatch: agent.focus?.match || 'name',
    windowTitles: (agent.captureWindowTitles || []).join(', '),
    launchPath: agent.launchPath || '',
    autoLaunch: Boolean(agent.autoLaunch),
  });
  showEditModal.value = true;
}

function openEditModal() {
  if (selectedAgent.value) editAgentById(selectedAgent.value.id);
}

async function saveAgent() {
  const payload = {
    name: agentForm.name,
    emoji: agentForm.emoji || '🖥️',
    category: agentForm.category,
    description: agentForm.description,
    focus: agentForm.focusTarget ? { target: agentForm.focusTarget, match: agentForm.focusMatch } : undefined,
    captureWindowTitles: agentForm.windowTitles.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    launchPath: agentForm.launchPath.trim() || undefined,
    autoLaunch: Boolean(agentForm.autoLaunch),
  };
  try {
    if (showEditModal.value && selectedId.value) await api.updateAgent(selectedId.value, payload);
    else await api.createAgent(payload);
    showAgentModal.value = false;
    showEditModal.value = false;
    Object.assign(agentForm, { name: '', emoji: '🖥️', category: '', description: '', focusTarget: '', focusMatch: 'name', windowTitles: '', launchPath: '', autoLaunch: false });
    await loadAgents();
  } catch (err: any) { notify(err.message); }
}

async function launchSelected() {
  if (!selectedId.value) return;
  try {
    const result = await api.launchAgent(selectedId.value);
    notify(result.detail || (result.ok ? '已请求启动应用' : '启动失败'));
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
    await api.chat(agentId, text);
    await loadAgentData();
    await loadAgents();
  } catch (err: any) { notify(err.message); }
  runningAgents.value.delete(agentId);
  runningAgents.value = new Set(runningAgents.value);
}

async function stopAgent() {
  if (!selectedId.value) return;
  try { await api.stop(selectedId.value); notify('已请求停止'); } catch (err: any) { notify(err.message); }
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

onMounted(async () => {
  const electronAPI = (window as any).electronAPI;
  electronAPI?.onControlExit?.(() => { controlled.value = false; });
  await loadConfig();
  await loadAgents();
  await loadAgentData();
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
    if ((activeTab.value === 'chat' || activeTab.value === 'desktop') && capabilities.value?.available) {
      void api.screenshot(config.value?.maxImageEdge || 1600, selectedId.value)
        .then((data) => { if (data.ok) frame.value = data.frame; })
        .catch(() => {});
    }
  }, 3000);
});

onUnmounted(() => {
  unsubscribeEvents?.();
  if (screenshotTimer) clearInterval(screenshotTimer);
});
</script>
