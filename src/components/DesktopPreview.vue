<template>
  <div class="desktop-pane">
    <div class="desktop-header">
      <span class="status-dot" :class="{ bad: !capabilities?.available }"></span>
      <span>{{ capabilities?.available ? `${capabilities.width}×${capabilities.height}` : '桌面不可用' }}</span>
      <button class="btn small" @click="$emit('refresh')">刷新</button>
      <button class="btn small" @click="$emit('permissions')">检查权限</button>
    </div>
    <div v-if="!capabilities?.available" class="empty" style="padding: 20px; font-size: 12px; line-height: 1.7">
      {{ capabilities?.reason || '正在检测桌面能力…' }}
    </div>
    <div v-else-if="notice" class="empty" style="padding: 20px; font-size: 13px; line-height: 1.7">
      {{ notice }}
    </div>
    <div v-else class="desktop-view" @click="onCanvasClick">
      <canvas ref="canvasEl" :width="frame?.width || 1" :height="frame?.height || 1"></canvas>
    </div>
    <div v-if="!notice" class="control-hint">
      预览只读 · 点击画面开启/关闭手动控制（点击后在画面中操作本机；按 Esc 退出控制）
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{ frame: any; capabilities: any; controlled: boolean; notice?: string }>();
const emit = defineEmits(['refresh', 'permissions', 'input', 'toggle-control']);
const canvasEl = ref<HTMLCanvasElement | null>(null);

watch(() => props.frame, async (frame) => {
  if (!frame) return;
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const canvas = canvasEl.value;
  if (!canvas) return;
  canvas.width = frame.width;
  canvas.height = frame.height;
  const image = new Image();
  image.onload = () => canvas.getContext('2d')?.drawImage(image, 0, 0);
  image.src = `data:image/png;base64,${frame.data}`;
});

function onCanvasClick(event: MouseEvent) {
  if (!props.controlled) {
    emit('toggle-control');
    return;
  }
  const canvas = canvasEl.value;
  if (!canvas || !props.frame) return;
  const rect = canvas.getBoundingClientRect();
  const imageX = ((event.clientX - rect.left) / rect.width) * props.frame.width;
  const imageY = ((event.clientY - rect.top) / rect.height) * props.frame.height;
  // 窗口截图需要把图片坐标换算回桌面坐标
  const scale = Number(props.frame.scale) || 1;
  const x = Math.round((Number(props.frame.originX) || 0) + imageX / scale);
  const y = Math.round((Number(props.frame.originY) || 0) + imageY / scale);
  emit('input', { type: 'click', x, y });
}

function onKeydown(event: KeyboardEvent) {
  if (!props.controlled) return;
  if (event.key === 'Escape') {
    emit('toggle-control');
    return;
  }
  event.preventDefault();
  const modifiers: string[] = [];
  if (event.ctrlKey) modifiers.push('ctrl');
  if (event.shiftKey) modifiers.push('shift');
  if (event.altKey) modifiers.push('alt');
  if (event.metaKey) modifiers.push('meta');
  emit('input', { type: 'key', key: event.key, modifiers });
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>
