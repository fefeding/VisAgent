<template>
  <div class="card-grid">
    <div v-if="!tasks.length" class="empty">该应用还没有任务</div>
    <div v-for="task in tasks" :key="task.id" class="card">
      <div class="row">
        <h3>{{ task.title }}</h3>
        <span class="agent-badge" :class="{ off: task.status !== 'done' }">{{ statusLabel(task.status) }}</span>
      </div>
      <div class="muted" style="font-size: 12px">{{ task.goal }}</div>
      <ol v-if="task.steps?.length" class="steps">
        <li v-for="(step, index) in task.steps" :key="index">{{ step }}</li>
      </ol>
      <div v-if="task.result" class="muted" style="font-size: 12px; margin-top: 8px">结果：{{ task.result }}</div>
      <div class="row" style="margin-top: 12px">
        <span class="muted mono" style="font-size: 11px">{{ new Date(task.createdAt).toLocaleString() }}</span>
        <div style="display: flex; gap: 6px">
          <button class="btn small" :disabled="task.status === 'done'" @click="$emit('update', task.id, { status: 'done' })">完成</button>
          <button class="btn small danger" @click="$emit('delete', task.id)">删除</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
defineProps<{ tasks: any[] }>();
defineEmits(['update', 'delete']);
const statusLabel = (status: string) => ({ pending: '待处理', running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消' }[status] || status);
</script>
