<script setup lang="ts">
import { ref, watch, computed, h, onMounted, onUnmounted } from "vue";
import { NButton, NSpace, NPagination, NSelect, NIcon, NSlider, useMessage, useDialog } from "naive-ui";
import type { DataTableColumns } from "naive-ui";
import type Database from "@tauri-apps/plugin-sql";
import { Pencil, Trash, Refresh } from "@vicons/ionicons5";
import {
  fetchPrices,
  smartSearch,
  deletePrices,
  fetchImportVersions,
  resolveFilteredRecords,
  IMPORT_FILTER_NONE,
  type PriceFilter,
  type PriceRecord,
  type ScoredRecord,
  type SearchMode,
  type SearchOptions,
  type ImportVersion,
} from "../api/db";
import { listen } from "@tauri-apps/api/event";
import { pickExcelFile, importExcelFile, exportExcel } from "../api/excel";
import { formatBeijingTime } from "../utils/time";
import { buildFileFilterOptions, buildTimeFilterOptions } from "../utils/tableOptions";
import { buildExportRows } from "../utils/exportRows";

const props = defineProps<{
  db: Database;
  categories: { id: number; name: string }[];
  categoryId: number | null;
  refreshKey: number;
}>();

const emit = defineEmits<{
  importDone: [];
  edit: [row: PriceRecord];
  new: [];
}>();

const message = useMessage();
const dialog = useDialog();
const loading = ref(false);
const hasLoaded = ref(false);
const importing = ref(false);
const importProgress = ref("");
const scoredData = ref<ScoredRecord[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(50);
const keyword = ref("");
const checkedRowKeys = ref<number[]>([]);
const candidateTruncated = ref(false);

// 导入批次筛选
const importVersions = ref<ImportVersion[]>([]);
const importFileFilter = ref("");
const importedAtFilter = ref("");

// 搜索模式
const searchMode = ref<SearchMode>("smart");
const fuzzyThreshold = ref(0.7);

const searchModeOptions = [
  { label: "智能", value: "smart" },
  { label: "精确", value: "exact" },
  { label: "通配符", value: "glob" },
];

const pageSizeOptions = [
  { label: "20 条/页", value: 20 },
  { label: "50 条/页", value: 50 },
  { label: "100 条/页", value: 100 },
];

// 版本（文件名）下拉选项
const fileFilterOptions = computed(() => buildFileFilterOptions(importVersions.value));

// 导入时间下拉选项（选中文件名后只列该文件对应的批次时间）
const timeFilterOptions = computed(() =>
  buildTimeFilterOptions(importVersions.value, importFileFilter.value)
);

// 从 scoredData 提取 record 用于表格显示
const data = computed(() => scoredData.value.map(s => s.record));

// 动态 placeholder
const searchPlaceholder = computed(() => {
  switch (searchMode.value) {
    case "smart":
      return "搜索（支持模糊匹配）";
    case "exact":
      return "搜索（精确匹配）";
    case "glob":
      return "搜索（支持 * 和 ?）";
    default:
      return "搜索型号/备注";
  }
});

const columns: DataTableColumns<PriceRecord> = [
  { type: "selection", width: 40 },
  { title: "分类", key: "category_name", width: 110, ellipsis: { tooltip: true } },
  { title: "规格型号", key: "model", ellipsis: { tooltip: true }, sorter: (a, b) => (a.model ?? "").localeCompare(b.model ?? "") },
  {
    title: "口径",
    key: "caliber",
    width: 120,
    ellipsis: { tooltip: true },
    render: (row) => row.caliber ?? "-",
  },
  {
    title: "参考价格(元)",
    key: "price",
    width: 120,
    align: "right",
    sorter: (a, b) => (a.price ?? 0) - (b.price ?? 0),
    render: (row) => (row.price != null ? `¥${row.price}` : "-"),
  },
  { title: "备注", key: "remark", width: 150, ellipsis: { tooltip: true } },
  {
    title: "导入文件",
    key: "import_file",
    width: 300,
    ellipsis: { tooltip: true },
    render: (row) => row.import_file ?? "-",
  },
  {
    title: "导入时间",
    key: "imported_at",
    width: 170,
    render: (row) => formatBeijingTime(row.imported_at),
  },
  {
    title: "修改时间",
    key: "updated_at",
    width: 170,
    render: (row) => formatBeijingTime(row.updated_at),
  },
  {
    title: "操作",
    key: "actions",
    width: 80,
    align: "center",
    render(row) {
      return h(NSpace, { size: 4, justify: "center" }, {
        default: () => [
          h(NButton, {
            size: "small",
            quaternary: true,
            circle: true,
            onClick: () => emit("edit", row),
          }, {
            icon: () => h(NIcon, null, { default: () => h(Pencil) }),
          }),
          h(NButton, {
            size: "small",
            quaternary: true,
            circle: true,
            type: "error",
            onClick: () => confirmDelete(row.id),
          }, {
            icon: () => h(NIcon, null, { default: () => h(Trash) }),
          }),
        ],
      });
    },
  },
];

const showEmpty = computed(() => !loading.value && !hasLoaded.value);
const showTable = computed(() => hasLoaded.value);
const showSkeleton = computed(() => loading.value && !hasLoaded.value);

async function loadImportVersions() {
  try {
    importVersions.value = await fetchImportVersions(props.db);
    // 清理已不存在的筛选值
    if (
      importFileFilter.value &&
      importFileFilter.value !== IMPORT_FILTER_NONE &&
      !importVersions.value.some((v) => v.import_file === importFileFilter.value)
    ) {
      importFileFilter.value = "";
    }
    if (importFileFilter.value === IMPORT_FILTER_NONE) {
      importedAtFilter.value = "";
    } else {
      // 时间筛选只在当前选中的文件范围内校验
      const scopedVersions = importFileFilter.value
        ? importVersions.value.filter((v) => v.import_file === importFileFilter.value)
        : importVersions.value;
      if (
        importedAtFilter.value &&
        !scopedVersions.some((v) => v.imported_at === importedAtFilter.value)
      ) {
        importedAtFilter.value = "";
      }
    }
  } catch (e: any) {
    console.error("加载导入版本失败:", e);
  }
}

function currentFilter(): PriceFilter {
  return {
    categoryId: props.categoryId,
    keyword: keyword.value,
    importFile: importFileFilter.value || null,
    importedAt: importedAtFilter.value || null,
  };
}

function currentSearchOptions(): SearchOptions {
  return { mode: searchMode.value, fuzzyThreshold: fuzzyThreshold.value };
}

async function loadData() {
  loading.value = true;
  try {
    const filter = currentFilter();
    // 有关键字且是智能/通配符模式，使用 smartSearch
    if (keyword.value.trim() && searchMode.value !== "exact") {
      const result = await smartSearch(props.db, filter, currentSearchOptions(), page.value, pageSize.value);
      scoredData.value = result.data;
      total.value = result.total;
      candidateTruncated.value = result.truncated ?? false;
    } else {
      // 精确模式或无关键字，使用普通 fetchPrices
      const result = await fetchPrices(props.db, filter, page.value, pageSize.value);
      scoredData.value = result.data.map(r => ({ record: r, score: 0 }));
      total.value = result.total;
      candidateTruncated.value = false;
    }
    hasLoaded.value = true;
  } catch (e: any) {
    message.error("加载失败: " + e);
  } finally {
    loading.value = false;
  }
}

function triggerLoad() {
  page.value = 1;
  checkedRowKeys.value = [];
  loadData();
}

function confirmDelete(id: number) {
  dialog.warning({
    title: "确认删除",
    content: "确定删除这条价格记录吗？",
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: () => doDelete([id]),
  });
}

async function doDelete(ids: number[]) {
  try {
    await deletePrices(props.db, ids);
    message.success(`已删除 ${ids.length} 条`);
    checkedRowKeys.value = checkedRowKeys.value.filter((k) => !ids.includes(k));
    await loadImportVersions();
    loadData();
  } catch (e: any) {
    message.error("删除失败: " + e);
  }
}

function confirmBatchDelete() {
  if (checkedRowKeys.value.length === 0) return;
  const count = checkedRowKeys.value.length;
  dialog.warning({
    title: "确认删除",
    content: `确定删除选中的 ${count} 条记录吗？`,
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: () => doDelete([...checkedRowKeys.value]),
  });
}

async function handleDeleteFiltered() {
  try {
    // 解析当前筛选实际命中的记录，与列表/导出同源
    const { records, truncated } = await resolveFilteredRecords(
      props.db,
      currentFilter(),
      currentSearchOptions()
    );
    if (records.length === 0) {
      message.warning("当前筛选条件下没有可删除的数据");
      return;
    }
    const ids = records.map((r) => r.id);
    const count = ids.length;
    const hasFilter =
      props.categoryId !== null ||
      !!keyword.value.trim() ||
      !!importFileFilter.value ||
      !!importedAtFilter.value;
    const baseContent = hasFilter
      ? `将删除当前筛选条件下的全部 ${count} 条记录，且不可恢复。`
      : `当前未设置任何筛选条件，将删除全部 ${count} 条记录，且不可恢复！`;
    const truncatedNote = truncated
      ? "\n注意：命中结果超过 2000 条候选上限，仅基于最新 2000 条候选处理。"
      : "";
    const content = baseContent + truncatedNote;
    dialog.warning({
      title: "删除筛选结果",
      content,
      positiveText: "继续",
      negativeText: "取消",
      onPositiveClick: () => confirmDeleteFiltered(ids),
    });
  } catch (e: any) {
    message.error("获取筛选结果失败: " + e);
  }
}

function confirmDeleteFiltered(ids: number[]) {
  dialog.error({
    title: "再次确认删除",
    content: `请再次确认：将永久删除 ${ids.length} 条记录，删除后无法恢复。`,
    positiveText: "确认删除",
    negativeText: "取消",
    onPositiveClick: () => doDeleteFiltered(ids),
  });
}

async function doDeleteFiltered(ids: number[]) {
  try {
    await deletePrices(props.db, ids);
    message.success(`已删除 ${ids.length} 条`);
    checkedRowKeys.value = [];
    await loadImportVersions();
    triggerLoad();
  } catch (e: any) {
    message.error("删除失败: " + e);
  }
}

async function handleImport() {
  if (importing.value) return;
  try {
    const path = await pickExcelFile();
    if (!path) return;
    importing.value = true;
    importProgress.value = "正在导入...";
    const summary = await importExcelFile(path);
    if (summary.total === 0) {
      message.warning("未读取到数据");
    } else {
      message.success(`导入完成: ${summary.success}/${summary.total} 条`);
      if (summary.invalid_price_count > 0) {
        message.warning(`${summary.invalid_price_count} 行价格无法解析，已按空价格导入`);
      }
    }
    await loadImportVersions();
    emit("importDone");
  } catch (e: any) {
    message.error("导入失败: " + e);
  } finally {
    importing.value = false;
    importProgress.value = "";
  }
}

async function handleExport() {
  try {
    const { records: all, truncated } = await resolveFilteredRecords(
      props.db,
      currentFilter(),
      currentSearchOptions()
    );
    const ok = await exportExcel(buildExportRows(all));
    if (ok) {
      message.success(`导出成功，共 ${all.length} 条`);
      if (truncated) {
        message.warning("结果超过 2000 条候选上限，仅导出最新 2000 条候选");
      }
    }
  } catch (e: any) {
    message.error("导出失败: " + e);
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;
function onSearch() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(triggerLoad, 300);
}

function onModeChange() {
  triggerLoad();
}

function onThresholdChange() {
  triggerLoad();
}

function onImportFileChange() {
  importedAtFilter.value = "";
  triggerLoad();
}

function onImportedAtChange() {
  triggerLoad();
}

function onPageChange(p: number) {
  page.value = p;
  loadData();
}

function onPageSizeChange(ps: number) {
  pageSize.value = ps;
  triggerLoad();
}

// Watch category changes from sidebar
watch(() => props.categoryId, () => {
  triggerLoad();
});

// Watch refreshKey for import/save/delete
watch(() => props.refreshKey, () => {
  loadImportVersions();
  if (hasLoaded.value) {
    loadData();
  }
});

// Auto-load on mount
let unlistenImportProgress: (() => void) | null = null;
onMounted(async () => {
  loadImportVersions();
  try {
    unlistenImportProgress = await listen<{ current: number; total: number }>(
      "import-progress",
      (event) => {
        importProgress.value = `正在导入 ${event.payload.current}/${event.payload.total}...`;
      }
    );
  } catch (e) {
    console.error("监听导入进度失败:", e);
  }
});
onUnmounted(() => {
  unlistenImportProgress?.();
});
loadData();
</script>

<template>
  <div style="display: flex; flex-direction: column; height: 100%; gap: 12px;">
    <!-- Toolbar -->
    <div style="display: flex; justify-content: space-between; flex-shrink: 0;">
      <n-space align="center">
        <!-- 搜索模式选择器 -->
        <n-select
          v-model:value="searchMode"
          :options="searchModeOptions"
          size="small"
          style="width: 90px;"
          @update:value="onModeChange"
        />
        <!-- 搜索输入框 -->
        <n-input
          v-model:value="keyword"
          :placeholder="searchPlaceholder"
          clearable
          size="small"
          style="width: 200px;"
          @update:value="onSearch"
        />
        <!-- 模糊强度滑块（仅智能模式） -->
        <div v-if="searchMode === 'smart'" style="display: flex; align-items: center; gap: 8px;">
          <n-text depth="3" style="font-size: 12px; white-space: nowrap;">模糊度</n-text>
          <n-slider
            v-model:value="fuzzyThreshold"
            :min="0.5"
            :max="1"
            :step="0.1"
            :format-tooltip="(v: number) => v.toFixed(1)"
            style="width: 80px;"
            @update:value="onThresholdChange"
          />
        </div>
      </n-space>
      <n-space>
        <n-button size="small" type="primary" :loading="importing" @click="handleImport">
          {{ importing ? importProgress : "导入 Excel" }}
        </n-button>
        <n-button size="small" @click="handleExport">导出 Excel</n-button>
        <n-button size="small" quaternary circle @click="loadData">
          <template #icon><n-icon :component="Refresh" /></template>
        </n-button>
      </n-space>
    </div>

    <!-- 版本筛选 -->
    <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
      <n-text depth="3" style="font-size: 12px; white-space: nowrap;">版本筛选</n-text>
      <n-select
        v-model:value="importFileFilter"
        :options="fileFilterOptions"
        size="small"
        style="width: 420px;"
        @update:value="onImportFileChange"
      />
      <n-select
        v-model:value="importedAtFilter"
        :options="timeFilterOptions"
        :disabled="importFileFilter === IMPORT_FILTER_NONE"
        size="small"
        style="width: 320px;"
        @update:value="onImportedAtChange"
      />
      <n-text v-if="candidateTruncated" type="warning" style="font-size: 12px;">
        结果超过 2000 条候选上限，列表/导出/删除仅基于最新 2000 条候选
      </n-text>
    </div>

    <!-- Content area -->
    <div style="flex: 1; overflow: hidden; display: flex; flex-direction: column;">

      <!-- Skeleton loading (first load) -->
      <div v-if="showSkeleton" style="flex: 1; display: flex; flex-direction: column; gap: 6px;">
        <div v-for="i in 12" :key="i" :style="{
          height: '32px',
          borderRadius: '4px',
          backgroundColor: '#f0f0f0',
          animation: 'pulse 1.5s ease-in-out infinite',
          animationDelay: `${i * 0.05}s`,
        }" />
      </div>

      <!-- Empty state -->
      <div v-else-if="showEmpty" style="flex: 1; display: flex; align-items: center; justify-content: center;">
        <n-text depth="3">请选择分类或搜索型号查看数据</n-text>
      </div>

      <!-- Data table -->
      <div v-else-if="showTable" style="flex: 1; display: flex; flex-direction: column; overflow: hidden;">
        <n-data-table
          :columns="columns"
          :data="data"
          :loading="loading"
          :row-key="(row: any) => row.id"
          v-model:checked-row-keys="checkedRowKeys"
          :scroll-x="1580"
          :row-props="() => ({ style: { fontSize: '13px' } })"
          size="small"
          flex-height
          style="flex: 1;"
        />

        <!-- Pagination footer -->
        <div style="display: flex; justify-content: space-between; align-items: center; padding-top: 8px; flex-shrink: 0;">
          <n-space size="small">
            <n-button size="small" type="primary" @click="emit('new')">新增</n-button>
            <n-button size="small" type="error" :disabled="checkedRowKeys.length === 0" @click="confirmBatchDelete">
              批量删除 ({{ checkedRowKeys.length }})
            </n-button>
            <n-button size="small" type="error" ghost :disabled="total === 0" @click="handleDeleteFiltered">
              删除筛选结果
            </n-button>
          </n-space>
          <n-space size="small" align="center">
            <n-text depth="3" style="font-size: 12px;">共 {{ total }} 条</n-text>
            <n-select
              :value="pageSize"
              :options="pageSizeOptions"
              size="small"
              style="width: 100px;"
              @update:value="onPageSizeChange"
            />
            <n-pagination
              :page="page"
              :page-count="Math.ceil(total / pageSize) || 1"
              :page-slot="5"
              size="small"
              @update:page="onPageChange"
            />
          </n-space>
        </div>
      </div>

    </div>
  </div>
</template>

<style scoped>
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
</style>
