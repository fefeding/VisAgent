<template>
  <div class="settings-wrap">
    <h2>AI 模型</h2>
    <div class="field">
      <label>API Base URL（OpenAI 兼容）</label>
      <input :value="config?.ai?.baseUrl" @input="update('baseUrl', ($event.target as HTMLInputElement).value)" placeholder="https://api.openai.com/v1" />
    </div>
    <div class="field">
      <label>API Key（留空表示不修改）</label>
      <input v-model="apiKey" type="password" placeholder="输入新的 API Key 以更新" />
    </div>
    <div class="field">
      <label>模型名称</label>
      <input :value="config?.ai?.model" @input="update('model', ($event.target as HTMLInputElement).value)" placeholder="gpt-4o-mini" />
    </div>
    <div class="field">
      <label>最大迭代次数（单次任务）</label>
      <input :value="config?.ai?.maxIterations" type="number" min="1" max="200" @input="update('maxIterations', Number(($event.target as HTMLInputElement).value))" />
    </div>
    <label class="toggle" style="margin-bottom: 12px">
      <input type="checkbox" :checked="config?.ai?.vision" @change="update('vision', ($event.target as HTMLInputElement).checked)" /> 启用视觉输入（把截图发给模型）
    </label>

    <h2 style="margin-top: 28px">桌面控制</h2>
    <label class="toggle" style="margin-bottom: 12px">
      <input type="checkbox" :checked="config?.allowInput" @change="emit('update', { allowInput: ($event.target as HTMLInputElement).checked })" /> 允许 AI 注入键鼠
    </label>
    <div class="field">
      <label>截图最长边（像素）</label>
      <input :value="config?.maxImageEdge" type="number" min="320" max="4096" @input="emit('update', { maxImageEdge: Number(($event.target as HTMLInputElement).value) })" />
    </div>

    <button class="btn primary" :disabled="saving" @click="save">保存设置</button>
    <div class="muted" style="margin-top: 18px; font-size: 12px; line-height: 1.7">
      配置保存在 <span class="mono">~/.visagent/config.json</span>。关闭键鼠注入后，AI 仍可截图和读取剪贴板，但不能点击、输入或按键。<br />
      macOS 首次使用需给运行本服务的终端 / Node 授予「屏幕录制」与「辅助功能」权限，可在「桌面预览」中检查权限。
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';

defineProps<{ config: any }>();
const emit = defineEmits(['update', 'save']);
const apiKey = ref('');
const saving = ref(false);

function update(key: string, value: any) {
  emit('update', { ai: { [key]: value } });
}

function save() {
  saving.value = true;
  emit('save', apiKey.value ? { ai: { apiKey: apiKey.value } } : {});
  setTimeout(() => { saving.value = false; apiKey.value = ''; }, 500);
}
</script>
