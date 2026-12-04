<template>
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-mark">👁</div>
      <div>
        <div class="brand-name">VisAgent</div>
        <div class="brand-sub">本机多软件 AI 助手</div>
      </div>
    </div>
    <div class="section-title">
      <span>应用 Agent</span>
      <button class="btn small" @click="$emit('create')">+ 新建</button>
    </div>
    <div class="agent-list">
      <div
        v-for="agent in agents"
        :key="agent.id"
        class="agent-item"
        :class="{ active: agent.id === selectedId }"
        @click="$emit('select', agent.id)"
      >
        <div class="agent-emoji">{{ agent.emoji || '🖥️' }}</div>
        <div class="agent-meta">
          <div class="agent-name">{{ agent.name }}</div>
          <div class="agent-desc">{{ agent.category || agent.description || '未分类应用' }}</div>
        </div>
        <span class="agent-badge" :class="{ off: !agent.enabled }">
          {{ agent.running ? '运行中' : agent.enabled ? '就绪' : '停用' }}
        </span>
        <button class="btn small" title="编辑此应用" @click.stop="$emit('edit', agent.id)">✎</button>
      </div>
      <div v-if="!agents.length" class="empty" style="padding: 30px 10px">
        还没有应用 Agent<br /><span class="muted">点击「新建」添加一个要托管的软件</span>
      </div>
    </div>
    <div class="sidebar-footer">
      <button class="btn small" style="flex: 1" @click="$emit('settings')">⚙ 设置</button>
      <button class="btn small" @click="$emit('refresh')" title="刷新列表">↻</button>
    </div>
  </aside>
</template>

<script setup lang="ts">
defineProps<{ agents: any[]; selectedId: string }>();
defineEmits(['select', 'create', 'edit', 'settings', 'refresh']);
</script>
