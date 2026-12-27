<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useDismissable } from '../../composables/use-dismissable.js';
import { useChatStore } from '../../stores/chat.js';
import { activeRoute } from '../../services/storage.ts';
import { supportsVision } from '../../services/models.js';
import ChatPopover from './ChatPopover.vue';
import { MAX_ATTACHMENTS, isImageFile, isPdfFile, readImageAttachment, supportedFilesFromTransfer, transferHasFiles } from './attachments.js';
import { previewImage } from './image-preview.js';
import { extractPdfText, renderPdfPages } from './pdf-attachment.js';
import { IMAGE_TOKEN_ESTIMATE, estimateTokens } from './token-count.js';

const store = useChatStore();
const draft = store.currentDraft;
const routeName = computed(() => {
  const settings = store.state.settings;
  if (store.needsApiSetup.value) return '未连接';
  return activeRoute(settings)?.name
    || (settings.provider === 'utools' ? 'uTools AI' : '私有 API');
});
const destination = computed(() => {
  const count = draft.value.attachments.length + Number(Boolean(draft.value.pdf));
  return [store.state.currentAgent?.nickname, routeName.value, count ? `${count} 个附件` : ''].filter(Boolean).join(' · ');
});
const draftDialog = ref<HTMLDialogElement>();
const others = computed(() => store.pendingDrafts.value.filter(([, item]) =>
  item !== draft.value && (item.text || item.attachments.length || item.pdf) &&
  !item.attachments.some(image => image.loading) && !item.pdf?.loading));

function copyDraft(key: string) {
  const source = others.value.find(([id]) => id === key)?.[1];
  if (!source || store.hasDraft(draft.value)) return;
  Object.assign(draft.value, {
    text: source.text, imageMode: source.imageMode,
    attachments: [...source.attachments], pdf: source.pdf,
  });
  draftDialog.value?.close();
  focusComposer();
}

const textarea = ref();
const root = ref();
const popup = ref('');
const picker = ref<HTMLInputElement>();
const pdfDialog = ref<HTMLDialogElement>();
const pdfFile = ref<File | null>(null);
const dragging = ref(false);
const notice = ref('');
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

const needsApiSetup = store.needsApiSetup;
const displayedTokens = computed(() => needsApiSetup.value
  ? 0
  : store.tokenCount.value + estimateTokens(draft.value.text) + estimateTokens(draft.value.pdf?.content || '') + draft.value.attachments.length * IMAGE_TOKEN_ESTIMATE);
// uTools AI 的模型清单会标明每个模型吃不吃图片。确定不支持时才提醒——拿不到清单
// （私有 API 线路）一律当作支持，不能凭猜测拦住用户的图片。
const noVision = computed(() => !supportsVision(store.activeModel.value));
const canSend = computed(() => Boolean(
  !store.state.loading
  && store.state.currentAgent
  && (draft.value.text.trim() || draft.value.attachments.length || draft.value.pdf),
));

function warn(message: string) {
  notice.value = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.value = ''; }, 2600);
}

// 读图和压缩都要时间，先占一个位显示转圈，成功后原地替换成缩略图。
// 期间用户可能继续粘贴，所以每一步都基于当前列表重新算，不缓存快照。
async function addImages(files: File[]) {
  // 不拦，只提醒：模型清单可能滞后于实际能力，而且用户也许正打算顺手换个模型再发。
  if (noVision.value) warn(`${store.activeModel.value} 不识图，发之前先换个支持识图的模型`);
  const owner = draft.value;
  const room = MAX_ATTACHMENTS - owner.attachments.length;
  if (files.length > room) warn(`一条消息最多带 ${MAX_ATTACHMENTS} 张图片`);
  // 一次占满本批次的名额，避免解码期间再次粘贴超限。
  const batch = files.slice(0, Math.max(room, 0)).map(file => ({ file, id: crypto.randomUUID() }));
  for (const { file, id } of batch) owner.attachments.push({ id, url: '', name: file.name || '图片', loading: true });
  for (const { file, id } of batch) {
    if (!owner.attachments.some(item => item.id === id)) continue;
    try {
      const ready = await readImageAttachment(file);
      owner.attachments = owner.attachments.map((item) => (item.id === id ? ready : item));
    } catch (error) {
      owner.attachments = owner.attachments.filter((item) => item.id !== id);
      if (owner === draft.value) warn(error instanceof Error ? error.message : '这张图片读不出来，换一张试试');
    }
  }
}

function addFiles(files: File[]) {
  const images = files.filter(isImageFile);
  if (images.length) void addImages(images);
  const pdfs = files.filter(isPdfFile);
  if (!pdfs.length) return;
  if (pdfs.length > 1 || pdfFile.value || draft.value.pdf) {
    warn('一条消息只能添加一份 PDF');
    return;
  }
  pdfFile.value = pdfs[0];
  void nextTick(() => pdfDialog.value?.showModal());
}

async function choosePdf(mode: 'text' | 'images') {
  const file = pdfFile.value;
  pdfDialog.value?.close();
  pdfFile.value = null;
  if (!file) return;
  const owner = draft.value;
  const pending = { id: crypto.randomUUID(), name: file.name, content: '', loading: true, truncated: false };
  owner.pdf = pending;
  try {
    if (mode === 'text') {
      const result = await extractPdfText(file);
      if (owner.pdf?.id !== pending.id) return;
      owner.pdf = { ...pending, ...result, loading: false };
      if (result.truncated && owner === draft.value) warn('PDF 较长，仅提取了前 30000 字');
    } else {
      if (noVision.value) warn(`${store.activeModel.value} 不识图，请换一个支持识图的模型`);
      const pages = await renderPdfPages(file, MAX_ATTACHMENTS - owner.attachments.length);
      if (owner.pdf?.id !== pending.id) return;
      if (pages.length + owner.attachments.length > MAX_ATTACHMENTS) throw new Error('图片数量已变化，请减少图片后重新添加 PDF');
      owner.attachments.push(...pages);
      owner.pdf = null;
    }
  } catch (error) {
    if (owner.pdf?.id !== pending.id) return;
    owner.pdf = null;
    if (owner === draft.value) warn(error instanceof Error ? error.message : 'PDF 处理失败');
  }
}

function paste(event: ClipboardEvent) {
  const files = supportedFilesFromTransfer(event.clipboardData).filter((file) => !isPdfFile(file) || file.size !== 0);
  if (files.length) {
    event.preventDefault();
    addFiles(files);
    return;
  }
  const native = window.readClipboardPdf?.();
  if (native) {
    event.preventDefault();
    if ('error' in native) warn(native.error);
    else addFiles([new File([Uint8Array.from(native.bytes)], native.name, { type: 'application/pdf' })]);
    return;
  }
  // 复制的只是文字时仍由输入框正常粘贴；文件剪贴板不可读时明确提醒。
  if (/^[^\r\n]+\.pdf$/i.test(event.clipboardData?.getData('text/plain')?.trim() || '')) {
    warn('只获取到文件名，请拖入 PDF 或点击附件按钮选择文件');
  }
}

// 只有拖的是文件才接管：拖选中的文字进输入框仍然走浏览器默认行为
function dragOver(event: DragEvent) {
  if (!transferHasFiles(event.dataTransfer)) return;
  event.preventDefault();
  dragging.value = true;
}

function dragLeave(event: DragEvent) {
  // 在子元素之间移动也会触发 dragleave，只有真的移出整个输入区才取消高亮
  if (!root.value?.contains(event.relatedTarget as Node)) dragging.value = false;
}

function drop(event: DragEvent) {
  dragging.value = false;
  if (!transferHasFiles(event.dataTransfer)) return;
  // 文件拖放一律拦下：非图片文件要是走了默认行为，Electron 会把整个窗口导航到那个文件
  event.preventDefault();
  const files = supportedFilesFromTransfer(event.dataTransfer);
  if (files.length) addFiles(files);
  else warn('只支持拖入图片或 PDF');
}

function pick(event: Event) {
  const input = event.target as HTMLInputElement;
  addFiles(Array.from(input.files || []));
  // 清空选择，否则连着选同一张图不会再触发 change
  input.value = '';
}

function removeImage(id: string) {
  draft.value.attachments = draft.value.attachments.filter((item) => item.id !== id);
}

async function submit() {
  const owner = draft.value;
  const { text, attachments, pdf, imageMode } = owner;
  if (!canSend.value) return;
  if (needsApiSetup.value) return warn('请先选择 AI 线路');
  if (attachments.some(item => item.loading) || pdf?.loading || pdfFile.value) return warn('附件还在处理，稍等一下');
  if (imageMode && (attachments.length || pdf)) return warn('图片生成仅支持文字描述，请先移除附件');
  owner.text = '';
  owner.attachments = [];
  owner.pdf = null;
  const message = [text.trim(), pdf?.content].filter(Boolean).join('\n\n');
  const sent = await (imageMode ? store.sendImage(message) : store.send(message, attachments.map(item => item.url)));
  if (!sent && !store.hasDraft(owner)) Object.assign(owner, { text, attachments, pdf });
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  const ctrlMode = (store.state.settings.sendMode || 'ctrl-enter') === 'ctrl-enter';
  if (event.key === 'Enter' && !event.shiftKey && (ctrlMode ? event.ctrlKey || event.metaKey : !event.ctrlKey && !event.metaKey)) {
    event.preventDefault();
    submit();
  }
}

function togglePopup(value: string) {
  popup.value = popup.value === value ? '' : value;
}

function updateSetting(key: string, value: unknown) {
  // updateSettings 本身就是 Object.assign 语义，再展开一遍当前设置是多余的——
  // 还会把此刻可能处于中间态的字段原样写回去
  store.updateSettings({ [key]: value });
  popup.value = '';
}

useDismissable(root, () => Boolean(popup.value), () => { popup.value = ''; });

function focusComposer() {
  void nextTick(() => {
    textarea.value?.focus();
    const length = draft.value.text.length;
    textarea.value?.setSelectionRange(length, length);
  });
}

watch(draft, () => {
  pdfDialog.value?.close();
  draftDialog.value?.close();
  pdfFile.value = null;
  popup.value = '';
  notice.value = '';
});
onMounted(focusComposer);
watch(() => store.enterIntent.value.seq, focusComposer);
onBeforeUnmount(() => clearTimeout(noticeTimer));
</script>

<template>
  <footer ref="root" class="chat-composer" :class="{ 'has-images': draft.attachments.length || draft.pdf, dragging }"
    @dragover="dragOver" @dragleave="dragLeave" @drop="drop">
    <ChatPopover v-if="popup === 'api' || popup === 'params'" :kind="popup" @close="popup = ''" />
    <dialog ref="draftDialog" class="composer-dialog draft-dialog" aria-labelledby="draft-title">
      <h2 id="draft-title">带到当前对话 · {{ store.state.currentAgent?.nickname }}</h2>
      <p>{{ store.hasDraft(draft) ? '当前已有草稿，请先切换到空白话题。' : '复制文字和附件，保留原草稿。发送前请核对角色和线路。' }}</p>
      <div class="composer-actions">
        <button v-for="[key, item] in others" :key="key" type="button" :disabled="store.hasDraft(draft)" @click="copyDraft(key)">
          <b>{{ store.state.agents.find(agent => agent._id === item.agentId)?.nickname }} · {{ store.state.histories.find(topic => topic._id === key)?.title || '新话题' }}</b>
          <span>{{ item.text.length }} 字 · {{ item.attachments.length + Number(!!item.pdf) }} 个附件</span>
        </button>
      </div>
      <button class="dialog-cancel" type="button" @click="draftDialog?.close()">取消</button>
    </dialog>
    <dialog ref="pdfDialog" class="pdf-mode-dialog composer-dialog" aria-labelledby="pdf-mode-title" @close="pdfFile = null">
      <h2 id="pdf-mode-title">如何读取 {{ pdfFile?.name }}</h2>
      <div class="pdf-mode-actions composer-actions">
        <button type="button" @click="choosePdf('text')"><b>提取文字</b><span>适合可选中文字的 PDF</span></button>
        <button type="button" @click="choosePdf('images')"><b>按页面图片识别</b><span>适合扫描件，需识图模型，最多 4 页</span></button>
      </div>
      <button class="pdf-mode-cancel dialog-cancel" type="button" @click="pdfDialog?.close()">取消</button>
    </dialog>
    <!-- 隐藏在布局之外，避免它参与 tool-group 的间距和分隔线计算 -->
    <input ref="picker" class="image-picker" type="file" accept="image/*,application/pdf,.pdf" multiple tabindex="-1" aria-hidden="true" @change="pick">
    <div class="composer-card">
      <div v-if="draft.selection" class="selection-offer">
        <span>新选中 {{ draft.selection.length }} 字</span>
        <button type="button" @click="draft.text = [draft.text, draft.selection].filter(Boolean).join('\n'); draft.selection = ''; focusComposer()">追加到草稿</button>
        <button type="button" @click="draft.selection = ''">忽略</button>
      </div>
      <div v-if="draft.attachments.length || draft.pdf" class="attachment-strip">
        <div v-if="draft.pdf" class="pdf-attachment">
          <i class="iconfont icon-file" aria-hidden="true"></i>
          <span :title="draft.pdf.name">{{ draft.pdf.name }}</span>
          <small>{{ draft.pdf.loading ? '处理中' : draft.pdf.truncated ? '前 30000 字' : '文字' }}</small>
          <button type="button" :title="`移除 ${draft.pdf.name}`" :aria-label="`移除 ${draft.pdf.name}`" @click="draft.pdf = null"><i class="iconfont icon-close" aria-hidden="true"></i></button>
        </div>
        <div v-for="item in draft.attachments" :key="item.id" class="attachment" :class="{ loading: item.loading }">
          <span v-if="item.loading" class="attachment-spinner" role="status" aria-label="图片处理中"></span>
          <button v-else class="attachment-open" type="button" :title="`查看 ${item.name}`" @click="previewImage(item.url)">
            <img :src="item.url" :alt="item.name">
          </button>
          <button class="attachment-remove" type="button" :title="`移除 ${item.name}`" :aria-label="`移除 ${item.name}`" @click="removeImage(item.id)">
            <i class="iconfont icon-close" aria-hidden="true"></i>
          </button>
        </div>
        <span v-if="draft.attachments.length" class="attachment-hint" :class="{ blocked: noVision }">{{ noVision ? `${store.activeModel.value} 不支持识图` : '图片需所选模型支持识图' }}</span>
      </div>
      <div v-if="draft.imageMode" class="image-model-row">
        <span>图片模型</span>
        <input :value="store.state.settings.imageModel || 'gpt-image-1.5'" aria-label="图片模型" placeholder="gpt-image-1.5" @change="updateSetting('imageModel', ($event.target as HTMLInputElement).value.trim() || 'gpt-image-1.5')">
        <span v-if="store.state.settings.provider === 'utools'">请切换到支持图片生成的 API 线路</span>
      </div>
      <div class="textarea-wrap" @click="textarea?.focus()">
        <textarea ref="textarea" v-model="draft.text" aria-label="消息草稿" :placeholder="draft.imageMode ? '描述想生成的图片...' : '聊点什么吧...（可粘贴图片或 PDF）'" spellcheck="false" @keydown="keydown" @paste="paste"></textarea>
      </div>
      <div class="composer-tools">
        <div class="tool-group">
          <button class="attach-button" type="button" :title="`添加图片或 PDF（也可直接粘贴或拖入；图片最多 ${MAX_ATTACHMENTS} 张）`" aria-label="添加图片或 PDF" @click="picker?.click()">
            <i class="iconfont icon-file" aria-hidden="true"></i>
          </button>
          <button type="button" :title="draft.imageMode ? '切换到聊天' : '切换到图片生成'" :aria-label="draft.imageMode ? '切换到聊天' : '切换到图片生成'" :aria-pressed="draft.imageMode" @click="draft.imageMode = !draft.imageMode">
            <i class="iconfont icon-mofabang" aria-hidden="true"></i>
          </button>
          <button type="button" title="API 设置" aria-label="API 设置" :aria-expanded="popup === 'api'" @click="togglePopup('api')"><i class="iconfont icon-key" aria-hidden="true"></i></button>
          <button type="button" title="模型参数" aria-label="模型参数" :aria-expanded="popup === 'params'" @click="togglePopup('params')"><i class="iconfont icon-params" aria-hidden="true"></i></button>
          <div class="popup-anchor more-anchor">
            <button class="more-button" type="button" title="更多设置" aria-label="更多设置" :aria-expanded="popup === 'more'" @click="togglePopup('more')"><span aria-hidden="true"><svg width="16" height="16" viewBox="0 0 48 48" fill="none"><circle cx="24" cy="12" r="3.4" fill="currentColor"></circle><circle cx="24" cy="24" r="3.4" fill="currentColor"></circle><circle cx="24" cy="36" r="3.4" fill="currentColor"></circle></svg></span></button>
            <div v-if="popup === 'more'" class="composer-menu more-menu" role="menu">
              <button v-if="others.length" type="button" role="menuitem" @click="popup = ''; draftDialog?.showModal()">带到当前对话</button>
              <button type="button" role="menuitem" @click="store.state.view = 'help'; popup = ''">帮助中心</button>
              <button :class="{ active: store.state.settings.sendMode === 'enter' }" type="button" role="menuitemradio" @click="updateSetting('sendMode', 'enter')">Enter发送</button>
              <button :class="{ active: (store.state.settings.sendMode || 'ctrl-enter') === 'ctrl-enter' }" type="button" role="menuitemradio" @click="updateSetting('sendMode', 'ctrl-enter')">Ctrl+Enter发送</button>
            </div>
          </div>
        </div>
        <div class="tool-group-end">
          <span v-if="notice" class="composer-notice" role="status">{{ notice }}</span>
          <span v-else class="destination" :title="destination">{{ destination }}</span>
          <span class="token-count" :class="{ 'has-token': displayedTokens > 0 }">{{ displayedTokens.toLocaleString() }}</span>
          <button v-if="store.state.loading" class="send-button is-stop" type="button" title="停止生成" aria-label="停止生成" @click="store.stop">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="2"/></svg>
          </button>
          <button v-else class="send-button" type="button" title="发送" aria-label="发送" :disabled="!canSend" @click="submit">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg>
          </button>
        </div>
      </div>
    </div>
  </footer>
</template>

<style scoped>
/* 高度走变量：ChatPopover 的上沿要贴着输入区顶部，带图变高后它得跟着走 */
.chat-composer {
  --composer-height: 138px;
  position: relative;
  height: calc(var(--composer-height) + var(--offer-height, 0px));
  padding: 4px 16px 14px;
  display: flex;
  flex: 0 0 calc(var(--composer-height) + var(--offer-height, 0px));
  flex-direction: column;
  overflow: visible;
  background: transparent;
}
/* 带图时整条输入区变高，缩略图不挤占输入框 */
.chat-composer.has-images { --composer-height: 210px; }
.chat-composer:has(.image-model-row) { --composer-height: 170px; }
.chat-composer.has-images:has(.image-model-row) { --composer-height: 242px; }
.composer-card {
  min-width: 0;
  min-height: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--composer-border);
  border-radius: 14px;
  background: var(--composer-bg);
  box-shadow: var(--composer-shadow);
  transition: border-color .18s ease, box-shadow .18s ease;
}
.composer-card:focus-within {
  border-color: rgba(var(--primary-6), .55);
  box-shadow: 0 0 0 3px rgba(var(--primary-6), .12), var(--composer-shadow);
}
.chat-composer.dragging .composer-card {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(var(--primary-6), .18), var(--composer-shadow);
}
.image-model-row {
  min-height: 32px;
  padding: 6px 14px 0;
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text-3);
  font-size: 12px;
  overflow: hidden;
}
.image-model-row > span:first-child { flex: 0 0 auto; white-space: nowrap; }
.image-model-row input {
  width: 135px;
  flex: 0 0 135px;
  height: 24px;
  padding: 2px 6px;
  border: 1px solid var(--color-border-2);
  border-radius: 6px;
  color: var(--color-text-1);
  background: var(--color-fill-1);
}
.image-model-row span:last-child:not(:first-child) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.destination { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--color-text-3); font-size: 12px; }
.chat-composer:has(.selection-offer) { --offer-height: 32px; }
.selection-offer { display: flex; align-items: center; gap: 12px; padding: 0 12px; height: 32px; color: var(--color-text-2); font-size: 12px; }
.selection-offer button { color: var(--color-primary); font-weight: 600; }
.composer-dialog p { margin-top: 8px; line-height: 1.5; }
.composer-actions b { overflow-wrap: anywhere; }
.image-picker { display: none; }
.composer-dialog { width: min(420px, calc(100vw - 32px)); margin: auto; padding: 20px; border: 0; border-radius: 12px; color: var(--color-text-2); background: var(--color-bg-3); box-shadow: 0 12px 35px #0003; }
.composer-dialog::backdrop { background: #1d212980; }
.composer-dialog h2 { overflow-wrap: anywhere; color: var(--color-text-1); font-size: 16px; line-height: 1.4; }
.composer-actions { display: grid; gap: 8px; margin-top: 18px; }
.composer-actions button { min-height: 58px; padding: 10px 12px; border: 1px solid var(--color-border-2); border-radius: 8px; background: var(--color-bg-2); text-align: left; }
.composer-actions button:hover, .composer-actions button:focus-visible { border-color: var(--color-primary); }
.composer-actions b, .composer-actions span { display: block; line-height: 1.4; }
.composer-actions b { color: var(--color-text-1); }
.composer-actions span { margin-top: 3px; color: var(--color-text-3); font-size: 12px; }
.dialog-cancel { display: block; margin: 16px 0 0 auto; color: var(--color-text-3); }
.attachment-strip { height: 70px; padding: 8px 14px 0; display: flex; flex: 0 0 70px; align-items: center; gap: 8px; overflow-x: auto; scrollbar-width: none; }
.attachment-strip::-webkit-scrollbar { height: 0; }
.pdf-attachment { min-width: 0; max-width: 220px; height: 54px; padding: 7px 8px; display: grid; grid-template-columns: 18px minmax(0, 1fr) 18px; grid-template-rows: 20px 16px; column-gap: 5px; flex: 0 0 180px; align-items: center; border: 1px solid var(--color-border-2); border-radius: 8px; background: var(--color-fill-1); }
.pdf-attachment > .icon-file { grid-row: 1 / 3; color: var(--color-primary); font-size: 18px; }
.pdf-attachment > span { overflow: hidden; color: var(--color-text-1); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.pdf-attachment small { grid-column: 2; grid-row: 2; color: var(--color-text-3); font-size: 11px; }
.pdf-attachment button { grid-column: 3; grid-row: 1; width: 18px; height: 18px; }
.attachment { position: relative; width: 54px; height: 54px; flex: 0 0 54px; border: 1px solid var(--color-border-2); border-radius: 8px; background: var(--color-fill-1); }
.attachment-open { width: 100%; height: 100%; display: block; border-radius: 7px; overflow: hidden; cursor: zoom-in; }
.attachment-open img { width: 100%; height: 100%; display: block; object-fit: cover; }
.attachment-remove { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; display: grid; place-items: center; border-radius: 50%; color: #fff; background: #4e5969; box-shadow: 0 1px 3px #00000033; }
.attachment-remove:hover { background: #f53f3f; }
.attachment-remove .iconfont { font-size: 10px; line-height: 1; }
.attachment.loading { display: grid; place-items: center; }
.attachment-spinner { width: 18px; height: 18px; border: 2px solid var(--color-fill-3); border-top-color: var(--color-primary); border-radius: 50%; animation: attachment-spin .8s linear infinite; }
@keyframes attachment-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .attachment-spinner { animation-duration: 2.4s; } }
.attachment-hint { color: var(--color-text-3); font-size: 11px; white-space: nowrap; }
.attachment-hint.blocked { color: #f53f3f; }

.textarea-wrap { min-height: 0; flex: 1; padding: 10px 14px 2px; cursor: text; display: flex; }
textarea {
  width: 100%; height: 100%; padding: 0;
  overflow-y: auto; border: 0; outline: 0; resize: none;
  color: var(--color-text-1); background: transparent;
  font-size: 14.5px; line-height: 1.55;
}
textarea:focus, textarea:focus-visible { outline: 0; }
textarea::placeholder { color: var(--color-text-3); }

.composer-tools {
  height: 44px; flex: 0 0 44px;
  padding: 0 10px;
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
}
.tool-group { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.tool-group-end { min-width: 0; margin-left: auto; display: flex; align-items: center; gap: 8px; }
.composer-tools .tool-group > button,
.composer-tools .more-button {
  position: relative; width: 28px; height: 28px;
  display: grid; place-items: center;
  border-radius: 8px; color: var(--color-icon);
  transition: background .14s ease, color .14s ease;
}
.composer-tools .tool-group > button:hover,
.composer-tools .more-button:hover { color: var(--color-primary); background: var(--color-fill-2); }
.composer-tools .tool-group > button[aria-pressed="true"] { color: var(--color-primary); background: var(--color-primary-light-1); }
.composer-tools .attach-button .icon-file { font-size: 17px; }
.composer-tools .iconfont, .composer-tools .icon { display: block; font-size: 16px; line-height: 1; }
.popup-anchor { position: relative; width: 28px; height: 28px; flex: 0 0 28px; }
.composer-menu {
  position: absolute; z-index: 90; bottom: 34px; left: 0;
  padding: 6px; display: flex; flex-direction: column;
  border: 1px solid var(--color-border-2); border-radius: 10px;
  color: var(--color-text-2); background: var(--color-bg-2);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  font-size: 13px; line-height: 20px; white-space: nowrap;
}
.composer-tools .composer-menu > button {
  width: 100%; height: 34px; padding: 0 10px;
  display: flex; align-items: center; gap: 8px;
  border-radius: 6px; color: var(--color-text-2); text-align: left;
}
.composer-tools .composer-menu > button:hover,
.composer-tools .composer-menu > button.active { color: var(--color-text-1); background: var(--color-primary-light-1); }
.more-menu { left: 0; width: 136px; }

.composer-notice {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: #f53f3f; font-size: 11.5px; line-height: 1.2;
}
.token-count {
  flex: 0 0 auto;
  color: var(--color-text-3);
  font-size: 11px; font-variant-numeric: tabular-nums; line-height: 1;
}
.token-count.has-token { opacity: 1; font-size: 11.5px; }

.send-button {
  width: 30px; height: 30px; flex: 0 0 30px;
  display: grid; place-items: center;
  border-radius: 9px;
  color: #fff; background: #04795f;
  box-shadow: 0 1px 4px rgba(12, 164, 127, 0.30);
  transition: background .15s ease, transform .1s ease, opacity .15s ease, box-shadow .15s ease;
}
.send-button:hover:not(:disabled) {
  background: #03644e;
  box-shadow: 0 2px 8px rgba(12, 164, 127, 0.38);
}
.send-button:active:not(:disabled) { transform: scale(0.95); }
.send-button:disabled {
  opacity: .38;
  box-shadow: none;
  background: var(--color-fill-3);
  color: var(--color-text-3);
}
.send-button.is-stop {
  background: #d94b40;
  box-shadow: 0 1px 4px rgba(217, 75, 64, 0.32);
}
.send-button.is-stop:hover { background: #c0392b; }

@media (max-width: 600px) {
  .chat-composer { padding: 4px 8px 10px; }
  .image-model-row { padding: 6px 10px 0; gap: 6px; }
  .composer-tools { padding: 0 8px; gap: 4px; }
  .tool-group { gap: 1px; }
  .composer-tools .tool-group > button,
  .composer-tools .more-button,
  .popup-anchor { width: 26px; height: 26px; flex-basis: 26px; }
  .tool-group-end { gap: 5px; }
  .more-menu { left: auto; right: -28px; }
  .textarea-wrap { padding: 8px 10px 2px; }
}
@media (max-width: 490px) {
  .chat-composer { padding-top: 24px; }
  .destination, .composer-notice { position: absolute; text-align: right; top: 4px; left: 12px; right: 12px; }
}
</style>
