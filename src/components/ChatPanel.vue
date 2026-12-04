<template>
  <div class="panel">
    <div ref="logEl" class="chat-log">
      <div v-if="!messages.length" class="empty">
        <div style="font-size: 34px; margin-bottom: 12px">🤖</div>
        给这个应用派个任务吧<br />
        <span class="muted">例如：打开设置页面，把主题切换为深色，并告诉我当前版本号</span>
      </div>
      <div
        v-for="message in displayMessages"
        :key="message.id"
        class="message"
        :class="[message.role, { error: message.content && String(message.content).startsWith('运行失败') }]"
      >
        <div class="message-role">{{ roleLabel(message.role) }}</div>
        <template v-if="typeof message.content === 'string'">{{ message.content }}</template>
        <template v-else>
          <div v-for="(part, index) in message.content" :key="index">
            <span v-if="part.type === 'text'">{{ part.text }}</span>
            <img v-else-if="part.type === 'image_url'" :src="part.image_url.url" alt="桌面截图" />
          </div>
        </template>
      </div>
      <div v-if="running" class="muted" style="padding-left: 4px">● AI 正在操作中…</div>
    </div>
    <div class="composer">
      <textarea
        v-model="text"
        placeholder="输入任务描述… (Enter 发送，Shift+Enter 换行)"
        :disabled="running"
        @keydown.enter.exact.prevent="send"
      ></textarea>
      <button v-if="running" class="btn danger" @click="$emit('stop')">停止</button>
      <button v-else class="btn primary" :disabled="!text.trim()" @click="send">发送</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

const props = defineProps<{ messages: any[]; running: boolean }>();
const emit = defineEmits(['send', 'stop']);
const text = ref('');
const logEl = ref<HTMLElement | null>(null);

const displayMessages = computed(() => props.messages.filter((m: any) => m.display !== false));
const roleLabel = (role: string) => ({ user: '你', assistant: 'VisAgent', tool: '工具', system: '系统' }[role] || role);

function send() {
  const value = text.value.trim();
  if (!value) return;
  emit('send', value);
  text.value = '';
}

watch(() => props.messages.length, async () => {
  await nextTick();
  if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight;
});
</script>
