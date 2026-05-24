<script setup lang="ts">
defineProps<{ show: boolean }>();
const emit = defineEmits<{ "update:show": [value: boolean] }>();

function close() {
  emit("update:show", false);
}

defineExpose({ close });
</script>

<template>
  <n-modal
    :show="show"
    style="width: 300px"
    :bordered="false"
    :mask-closable="true"
    :transparent="false"
    @update:show="$emit('update:show', $event)"
  >
    <n-card
      :bordered="false"
      style="background-color: #fff;"
    >
      <div
        :style="{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '8px',
        }"
        @click="close"
      >
        <img
          src="/logo.jpg"
          alt="Logo"
          style="width: 150px; height: auto; object-fit: contain;"
        />
        <n-text style="font-size: 22px; font-weight: bold;">神华工程</n-text>
        <n-text style="font-size: 14px; font-weight: bold;">阀门价格大全 v1.0.0</n-text>
      </div>
    </n-card>
  </n-modal>
</template>