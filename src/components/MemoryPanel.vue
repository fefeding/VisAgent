<template>
  <div class="settings-wrap" style="max-width: none; width: 100%">
    <div style="display: flex; align-items: center; justify-content: space-between">
      <h2>流程记忆</h2>
      <button class="btn small" @click="showWorkflowForm = !showWorkflowForm">+ 添加流程</button>
    </div>
    <div v-if="showWorkflowForm" class="card" style="margin-bottom: 16px">
      <div class="field">
        <label>目标</label>
        <input v-model="workflowGoal" placeholder="例如：查看本月账单" />
      </div>
      <div class="field">
        <label>步骤（每行一步）</label>
        <textarea v-model="workflowSteps" class="mono" rows="4" style="width: 100%; background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px"></textarea>
      </div>
      <button class="btn primary small" @click="addWorkflow">保存</button>
    </div>
    <div v-if="!memory.workflows?.length" class="muted">还没有保存的流程。AI 在摸索出可复用路径时会自动保存。</div>
    <div v-for="workflow in memory.workflows" :key="workflow.id" class="card" style="margin-bottom: 10px">
      <div class="row">
        <h3>{{ workflow.goal }}</h3>
        <div>
          <span class="muted" style="font-size: 11px; margin-right: 10px">使用 {{ workflow.useCount }} 次</span>
          <button class="btn small danger" @click="$emit('delete-workflow', workflow.id)">删除</button>
        </div>
      </div>
      <ol class="steps"><li v-for="(step, index) in workflow.steps" :key="index">{{ step }}</li></ol>
      <div v-if="workflow.hints?.length" class="muted" style="font-size: 12px">提示：{{ workflow.hints.join('；') }}</div>
    </div>

    <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 26px">
      <h2>长期事实</h2>
      <button class="btn small" @click="showFactForm = !showFactForm">+ 添加事实</button>
    </div>
    <div v-if="showFactForm" class="card" style="margin-bottom: 16px">
      <div class="field">
        <label>内容</label>
        <input v-model="factContent" placeholder="例如：登录后默认进入工作台，需要先切换到企业版" />
      </div>
      <button class="btn primary small" @click="addFact">保存</button>
    </div>
    <div v-if="!memory.facts?.length" class="muted">还没有保存的事实。</div>
    <div v-for="fact in memory.facts" :key="fact.id" class="card" style="margin-bottom: 10px">
      <div class="row">
        <span>{{ fact.content }}</span>
        <button class="btn small danger" @click="$emit('delete-fact', fact.id)">删除</button>
      </div>
      <div class="muted" style="font-size: 11px">分类：{{ fact.category || 'general' }} · 重要度 {{ fact.importance }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';

defineProps<{ memory: any }>();
const emit = defineEmits(['add-workflow', 'delete-workflow', 'add-fact', 'delete-fact']);

const showWorkflowForm = ref(false);
const workflowGoal = ref('');
const workflowSteps = ref('');
const showFactForm = ref(false);
const factContent = ref('');

function addWorkflow() {
  if (!workflowGoal.value.trim()) return;
  emit('add-workflow', {
    goal: workflowGoal.value.trim(),
    steps: workflowSteps.value.split('\n').map((s) => s.trim()).filter(Boolean),
  });
  workflowGoal.value = '';
  workflowSteps.value = '';
  showWorkflowForm.value = false;
}

function addFact() {
  if (!factContent.value.trim()) return;
  emit('add-fact', { content: factContent.value.trim() });
  factContent.value = '';
  showFactForm.value = false;
}
</script>
