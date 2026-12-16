<script setup lang="ts">
import { karaokeStore } from '@/features/karaoke/store'
</script>

<template>
  <Teleport to="body">
    <div class="k-toasts" aria-live="polite">
      <TransitionGroup name="k-toast">
        <div v-for="toast in karaokeStore.toasts" :key="toast.id" class="k-toast">
          <span class="k-toast__check">✓</span>
          <span class="k-toast__body">
            <b>{{ toast.title }}</b>
            <span>{{ toast.message }}</span>
          </span>
          <button class="k-toast__close" title="关闭提示" @click="karaokeStore.dismissToast(toast.id)">×</button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.k-toasts {
  position: fixed;
  top: 118px;
  left: 50%;
  z-index: 5000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(400px, 80vw);
  transform: translateX(-50%);
  pointer-events: none;
}
.k-toast {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 8px 12px;
  border: 1px solid #e2e8f0;
  border-left: 4px solid #22c55e;
  border-radius: 8px;
  background: #fff;
  color: #1f2937;
  box-shadow: 0 10px 28px rgb(15 23 42 / 18%);
  pointer-events: auto;
}
.k-toast__check {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: #22c55e;
  color: #fff;
  font-size: 13px;
  font-weight: 700;
}
.k-toast__body { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 12px; }
.k-toast__body b { color: #111827; font-size: 13px; }
.k-toast__body span { color: #6b7280; }
.k-toast__close {
  margin-left: auto;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: #9ca3af;
  cursor: pointer;
  font-size: 18px;
  line-height: 1;
}
.k-toast__close:hover { color: #111827; }

.k-toast-enter-active, .k-toast-leave-active { transition: opacity 180ms ease, transform 180ms ease; }
.k-toast-enter-from, .k-toast-leave-to { opacity: 0; transform: translateY(-8px); }
</style>
