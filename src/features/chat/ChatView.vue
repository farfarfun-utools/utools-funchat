<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import AgentAvatar from '../agents/AgentAvatar.vue';
import { useChatStore } from '../../stores/chat.js';
import ChatComposer from './ChatComposer.vue';
import ChatExportMenu from './ChatExportMenu.vue';
import HistoryPanel from './HistoryPanel.vue';
import ImageLightbox from './ImageLightbox.vue';
import MessageItem from './MessageItem.vue';
import { host } from '../../services/utools.ts';
import { estimateTokens } from './token-count.ts';
import { capturing } from './message-tools.js';

const store = useChatStore();
const scroll = ref();
const content = ref();
const greeting = computed(() => ({ role: 'assistant', content: store.state.currentAgent?.content || '' }));
const needsApiSetup = store.needsApiSetup;
const quickQuestions = computed(() => (store.state.messages.length ? [] : store.state.currentAgent?.quick_questions || []));
const builtIn = typeof host.ai === 'function';
const manual = ref(!builtIn);
const quote = ref('');
const quoteDialog = ref<HTMLDialogElement>();

function useBuiltIn() {
  if (!builtIn) return;
  const route = store.state.settings.apiRoutes?.find(item => item.provider === 'utools');
  if (route) store.selectApiRoute(route.id);
  else store.saveApiRoute({ id: '', name: 'uTools AI', provider: 'utools', apiKey: '', baseUrl: '' });
}

function startQuote() {
  if (!quote.value.trim() || !store.newConversation()) return;
  store.currentDraft.value.text = quote.value + '\n\n';
  quoteDialog.value?.close();
  void nextTick(() => document.querySelector<HTMLTextAreaElement>('.chat-composer textarea')?.focus());
}

watch(store.currentDraft, () => quoteDialog.value?.close());
const apiSetup = reactive({ apiKey: store.state.settings.apiKey || '', baseUrl: store.state.settings.baseUrl || '' });
// 标题栏显示的话题名：已落盘的话题取它的标题，新话题还没有标题就先留空
const topicTitle = computed(() => store.agentHistories.value
  .find((history) => history._id === store.state.currentAgent?.chatId)?.title || '');
const headerModel = computed(() => store.activeModel.value);

const messageKeys = new WeakMap();
let messageKeySeed = 0;

function messageKey(message: unknown, index: number) {
  if (!message || typeof message !== 'object') return `${store.state.currentAgent?._id}-${index}`;
  if (!messageKeys.has(message)) messageKeys.set(message, `message-${++messageKeySeed}`);
  return messageKeys.get(message);
}

function saveApiSetup() {
  if (!apiSetup.apiKey.trim() && !apiSetup.baseUrl.trim()) return;
  // 走线路系统，否则这里存的配置在「API路线管理」里看不见
  store.saveApiRoute({
    id: '',
    name: '默认线路',
    provider: 'openai',
    apiKey: apiSetup.apiKey.trim(),
    baseUrl: apiSetup.baseUrl.trim(),
  });
}

// 距底多少像素以内仍算「贴着底」。留一点余量，避免行高抖动导致误判为用户已滚开。
const STICK_THRESHOLD = 60;
const stick = ref(true);

function atBottom() {
  const el = scroll.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD;
}

function onScroll() {
  stick.value = atBottom();
}

// 容器上有 scroll-behavior: smooth。程序化滚动若走平滑动画，
// 中途触发的 scroll 事件位置离底尚远，会把 stick 误判成 false 而中断跟随，
// 所以自动跟随一律用 instant；只有用户点「回到底部」才值得平滑。
function jumpToBottom(behavior = 'instant') {
  const el = scroll.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior });
  stick.value = true;
}

function scrollToBottom() {
  jumpToBottom('smooth');
}

// 跟随底部要盯容器高度，不能盯消息内容：有三种情况高度变了而数据没变——渲染是节流的，
// 最后一次尾随渲染落在数据变化之后；KaTeX 是懒加载的，到位后整条消息的公式会重排；
// 图片也是加载完才占到位置。盯 content 的那一版在每条回复收尾时都会停在离底一两行的地方。
// 顺带也省掉了每个 chunk 一次 nextTick 加一次 scrollHeight 读取。
// 只在用户贴着底时才跟随，否则他往上翻看上文会被每个新 token 拽回底部。
let observer: ResizeObserver | null = null;

onMounted(() => {
  if (typeof ResizeObserver !== 'function' || !content.value) return;
  observer = new ResizeObserver(() => { if (stick.value) jumpToBottom(); });
  observer.observe(content.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
});

// 自己刚发出消息，无论此前滚到哪都回到底部
watch(() => store.state.messages.length, async (next, previous) => {
  if (next <= previous || store.state.messages.at(-1)?.role !== 'user') return;
  await nextTick();
  jumpToBottom();
});

watch(() => [store.state.currentAgent?._id, store.state.currentAgent?.chatId], async () => {
  await nextTick();
  if (scroll.value) scroll.value.scrollTop = 0;
  // 按实际位置判定：短会话本来就在底部则继续跟随，长会话停在顶部则不跟随
  stick.value = atBottom();
});

</script>

<template>
  <main class="chat-view">
    <header v-if="store.state.currentAgent" class="chat-header">
      <button class="agent-switch" type="button" :aria-expanded="!store.state.sidebarCollapsed" aria-label="切换好友" @click="store.state.sidebarCollapsed = !store.state.sidebarCollapsed">
        <AgentAvatar :agent="store.state.currentAgent" :size="34" />
        <span class="switch-chevron" aria-hidden="true">⌄</span>
      </button>
      <div class="header-text">
        <b>{{ store.state.currentAgent.nickname }}</b>
        <small>
          <span v-if="topicTitle" class="header-topic">{{ topicTitle }}</span>
          <span v-if="headerModel">{{ headerModel }}</span>
          <span v-if="store.tokenCount.value > 0" class="header-tokens">{{ store.tokenCount.value.toLocaleString() }} tokens</span>
        </small>
      </div>
      <div class="header-actions">
        <button type="button" title="新话题" aria-label="新话题" @click="store.newConversation">
          <i class="iconfont icon-clear" aria-hidden="true"></i>
        </button>
        <button type="button" title="话题记录" aria-label="话题记录" @click="store.state.historyOpen = true">
          <i class="iconfont icon-huati" aria-hidden="true"></i>
        </button>
        <ChatExportMenu />
      </div>
    </header>
    <div v-if="store.state.saveError" class="save-error" role="alert">
      <span>会话未保存：{{ store.state.saveError }}</span>
      <button type="button" class="save-error-close" aria-label="关闭提示" @click="store.state.saveError = ''">×</button>
    </div>
    <!-- 包一层定位容器：输入区带图时会变高，按钮按「消息区底部」定位才不会被压住 -->
    <div class="messages-area">
      <button v-if="!stick" class="back-to-bottom" type="button" title="回到底部" @click="scrollToBottom">
        <i class="iconfont icon-down" aria-hidden="true"></i>
      </button>
      <section ref="scroll" class="messages" aria-live="polite" @scroll.passive="onScroll">
        <div ref="content" class="messages-content" :class="{ capturing }">
          <div v-if="needsApiSetup" class="api-setup-wrap">
            <form class="api-setup-card" @submit.prevent="saveApiSetup">
              <AgentAvatar class="setup-avatar" :agent="store.state.currentAgent" :size="60" />
              <h1>选择聊天线路</h1>
              <div class="setup-choices">
                <button type="button" class="setup-save" :disabled="!builtIn" @click="useBuiltIn">使用内置 AI</button>
                <button type="button" :aria-expanded="manual" @click="manual = !manual">连接我的 API</button>
              </div>
              <p class="setup-tips">{{ builtIn ? '使用内置 AI 无需填写密钥，发送时将使用 uTools AI。' : '当前环境未提供 uTools AI，可连接自己的 API。' }}</p>
              <template v-if="manual">
                <label class="setup-field"><span>API Key</span><input v-model="apiSetup.apiKey" type="password" autocomplete="off" placeholder="输入服务商提供的密钥"></label>
                <label class="setup-field"><span>API 地址（官方 Key 可留空）</span><input v-model="apiSetup.baseUrl" placeholder="https://api.example.com"></label>
                <button class="setup-save" type="submit" :disabled="!apiSetup.apiKey.trim() && !apiSetup.baseUrl.trim()">保存并开始</button>
              </template>
            </form>
            <button type="button" class="setup-help" @click="store.state.view = 'help'">查看配置教程</button>
          </div>
          <template v-else>
            <MessageItem v-if="greeting.content" :message="greeting" :agent="store.state.currentAgent" />
            <div v-if="quickQuestions.length" class="quick-questions">
              <button v-for="item in quickQuestions" :key="item" type="button" :disabled="store.state.loading" @click="store.send(item)">{{ item }}</button>
            </div>
            <MessageItem v-for="(message, index) in store.state.messages" :key="messageKey(message, index)"
              :message="message" :index="index" :agent="store.state.currentAgent" :last="index === store.state.messages.length - 1"
              :busy="store.state.loading" @quote="quote = $event; quoteDialog?.showModal()" @delete="store.deleteMessage" @retry="store.retryMessage" />
            <div v-if="store.state.loading" class="typing" role="status"><span></span><span></span><span></span></div>
          </template>
        </div>
      </section>
    </div>
    <ChatComposer />
    <dialog ref="quoteDialog" aria-labelledby="quote-title" class="quote-dialog" @close="quote = ''">
      <h2 id="quote-title">在新话题中引用</h2>
      <p>只带入下面的文字，不含原附件和其他消息。可编辑后再发送。</p>
      <textarea v-model="quote" aria-label="引用内容" />
      <footer><small>约 {{ estimateTokens(quote).toLocaleString() }} tokens</small>
        <button type="button" @click="quoteDialog?.close()">取消</button>
        <button type="button" class="setup-save" :disabled="!quote.trim()" @click="startQuote">放入新草稿</button>
      </footer>
    </dialog>
    <ImageLightbox />
    <Transition name="history-drawer"><HistoryPanel v-if="store.state.historyOpen" /></Transition>
  </main>
</template>

<style scoped>
.chat-view { position: relative; min-width: 0; height: 100vh; display: flex; flex: 1; flex-direction: column; background: var(--chat-bg); }
.save-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 14px 7px 16px; color: #b42318; background: #fff1ef; border-bottom: 1px solid rgba(180, 35, 24, 0.14); font-size: 12px; }
:global(body.dark) .save-error { color: #ff9c92; background: rgba(217, 75, 64, 0.16); border-bottom-color: rgba(255, 156, 146, 0.22); }
.save-error-close { width: 20px; height: 20px; flex: 0 0 20px; display: grid; place-items: center; border-radius: 4px; color: inherit; font-size: 15px; opacity: .75; }
.save-error-close:hover { opacity: 1; background: rgba(180, 35, 24, 0.12); }
.chat-header {
  position: relative; z-index: 10;
  height: 56px; padding: 0 12px 0 16px;
  display: flex; flex: 0 0 56px; align-items: center; gap: 10px;
  border-bottom: 1px solid var(--color-border-2);
  background: var(--header-bg);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.header-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.header-text b { overflow: hidden; color: var(--color-text-1); font-size: 14px; font-weight: 600; line-height: 1.2; text-overflow: ellipsis; white-space: nowrap; }
.header-text small { display: flex; align-items: center; gap: 6px; overflow: hidden; color: var(--color-text-3); font-size: 12px; line-height: 1.2; white-space: nowrap; }
/* 话题名可能很长，让它独占伸缩空间并省略，模型名和 token 数始终可见 */
.header-text small > span { flex: 0 0 auto; }
.header-text small > .header-topic { min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
.header-text small > span + span::before { content: "·"; margin-right: 6px; color: var(--color-text-4, var(--color-text-3)); }
.header-actions { position: relative; margin-left: auto; display: flex; flex: 0 0 auto; align-items: center; gap: 4px; }
.header-actions > button { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 50%; color: var(--color-icon); }
.header-actions > button:hover { color: var(--color-primary); background: var(--color-fill-1); }
.header-actions .iconfont { font-size: 17px; line-height: 1; }
.messages-area { position: relative; min-height: 0; display: flex; flex: 1; }
.messages { min-width: 0; flex: 1; overflow-y: auto; scrollbar-width: none; scroll-behavior: smooth; will-change: transform; }
.back-to-bottom { position: absolute; z-index: 20; bottom: 12px; left: 50%; width: 32px; height: 32px; display: grid; place-items: center; transform: translateX(-50%); border: 1px solid var(--color-border-2); border-radius: 50%; color: var(--color-text-2); background: var(--color-bg-2); box-shadow: 0 2px 8px #00000024; }
.back-to-bottom:hover { color: var(--color-primary); border-color: var(--color-primary); }
@media (prefers-reduced-motion: reduce) { .messages { scroll-behavior: auto; } }
.messages::-webkit-scrollbar { width: 0; }
/* 不要给会话列加宽度上限：这是双边气泡布局，头像就该贴着窗口两侧，
   居中限宽会在左右各留出一大片空白 */
.messages-content { min-height: 100%; padding: 26px 0 14px; }
/* 几百条消息的会话里，每次滚动浏览器都要把全部气泡重新布局、重新绘制一遍——而屏幕上
   同时也就放得下三四条。content-visibility 让视口外的气泡跳过布局和绘制，DOM 还在，
   所以导出、查找、滚动位置都不受影响；contain-intrinsic-size 的 auto 会记住它上次的真实
   高度，首次用 120px 占位，滚动条长度不至于来回跳。出图时整段都要量真实布局，故除外。 */
.messages-content:not(.capturing) > :deep(.chat-box-item) { content-visibility: auto; contain-intrinsic-size: auto 120px; }
.api-setup-wrap { margin: 40px clamp(16px, 5vw, 52px) 20px; }
.api-setup-card { position: relative; padding: 52px 24px 24px; border-radius: 12px; background: var(--color-bg-5); }
.setup-avatar { position: absolute; top: -26px; left: calc(50% - 30px); }
.api-setup-card h1 { margin-bottom: 24px; color: var(--color-text-2); font-size: 18px; font-weight: 700; line-height: 1.5; text-align: center; }
.setup-choices, .quote-dialog footer { display: flex; gap: 10px; align-items: center; }
.setup-choices button, .quote-dialog button { flex: 1; min-height: 36px; padding: 0 6px; border: 1px solid var(--color-border-2); border-radius: 9px; }
.setup-choices button[aria-expanded=true] { border-color: var(--color-primary); color: var(--color-primary); }
.setup-help { display: block; color: var(--color-primary); margin: 12px auto; }
.setup-field { display: block; margin: 12px 0; color: var(--color-text-2); line-height: 20px; }
.agent-switch { display: flex; align-items: center; gap: 3px; }
.switch-chevron { display: none; }
.quote-dialog { margin: auto; width: min(440px, 94vw); padding: 18px; border: none; border-radius: 14px; color: var(--color-text-1); background: var(--color-bg-3); }
.quote-dialog::backdrop { background: #0006; }
.quote-dialog p, .quote-dialog small { font-size: 12px; line-height: 1.6; color: var(--color-text-3); }
.quote-dialog p { margin-top: 8px; }
.quote-dialog textarea { width: 100%; height: min(180px, 42vh); padding: 10px; margin: 12px 0; line-height: 1.5; resize: vertical; background: var(--color-fill-1); border: 1px solid var(--color-border-2); border-radius: 8px; }
.quote-dialog footer { flex-wrap: wrap; }
.quote-dialog small { margin-right: auto; }
.setup-field input { width: 100%; height: 32px; margin-top: 6px; padding: 0 13px; border: 1px solid transparent; border-radius: 12px; outline: 0; background: var(--color-fill-2); }
.setup-field input:focus { border-color: var(--color-primary); background: var(--color-bg-2); }
.setup-save { width: calc(100% - 2px); height: 32px; margin-left: 1px; border-radius: 12px; color: #fff; background: #04795f; line-height: 22px; }
.setup-tips { margin-top: 12px; color: var(--color-text-3); font-size: 12px; line-height: 19.2px; }
.setup-save:disabled { color: var(--color-text-3); background: var(--color-fill-2); }
@media (max-width: 600px) {
  .api-setup-wrap { margin: 32px 0 12px; }
  .api-setup-card { padding: 40px 12px 12px; }
  .api-setup-card h1 { margin-bottom: 12px; }
  .setup-choices button { font-size: 13px; }
  .switch-chevron { display: inline; }
  .header-text small .header-tokens { display: none; }
  .header-text small > span { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
  .header-text small .header-topic ~ span { display: none; }
}
.quick-questions { margin: -18px 20px 30px 66px; display: flex; flex-wrap: wrap; gap: 8px; }
.quick-questions button { max-width: 100%; min-height: 30px; padding: 4px 14px; border: 1px solid var(--color-border-2); border-radius: 15px; color: var(--color-text-2); background: var(--color-bg-2); font-size: 13px; overflow-wrap: anywhere; }
.quick-questions button:hover:not(:disabled) { color: var(--color-primary); border-color: var(--color-primary); }
.quick-questions button:disabled { opacity: .5; }
.typing { width: 62px; height: 34px; margin: -18px 0 18px 66px; display: flex; align-items: center; justify-content: center; gap: 4px; border-radius: 3px 14px 14px; background: var(--color-bg-3); }
.typing span { width: 5px; height: 5px; border-radius: 50%; background: var(--color-text-3); animation: typing 1.2s infinite; }
.typing span:nth-child(2) { animation-delay: .15s; }
.typing span:nth-child(3) { animation-delay: .3s; }
@keyframes typing { 0%, 60%, 100% { transform: translateY(0); opacity: .45; } 30% { transform: translateY(-3px); opacity: 1; } }
</style>
