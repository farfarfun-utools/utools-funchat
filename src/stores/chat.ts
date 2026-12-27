import { computed, reactive, ref, watch } from 'vue';
import { streamChat } from '../services/chat.ts';
import { generateImage } from '../services/image-generation.ts';
import { host } from '../services/utools.ts';
import { clonePlain } from '../services/plain-clone.ts';
import { loadUtoolsModelInfo } from '../services/models.ts';
import {
  loadAgents,
  loadHistories,
  loadHistoryMessages,
  loadSettings,
  removeAgent,
  removeHistory,
  saveAgent,
  saveHistory,
  saveSettings,
  createRouteId,
  syncActiveRoute,
  activeRoute,
} from '../services/storage.ts';
import type { ImageAttachment } from '../features/chat/attachments.ts';
import { buildUserContent, hasContent, withPrefix } from '../features/chat/message-content.ts';
import { estimateConversationTokens, messageText } from '../features/chat/token-count.ts';
import { writeOptionalParams } from '../features/agents/agent-form.ts';
import { buildAgentFeatureIcon, isIconFontReady } from '../features/agents/avatar-presets.ts';
import type { ParamOverrides } from '../features/agents/agent-params.ts';
import type {
  Agent,
  AgentFormValues,
  AgentParams,
  ApiRoute,
  AppState,
  ChatMessage,
  History,
  Settings,
} from '../types.ts';

// 这些字段在原插件的导出数据里是可选的：值等于默认值且文档原本没有，就不要写进去，
// 否则「打开设置再保存」会凭空给文档加字段（见 tests/agent-compat.test.ts）。
const OPTIONAL_AGENT_FIELDS = {
  autoPrefix: '',
  superPanel: false,
  status: '',
  callback: '',
  api_id: '',
  isFly: false,
  isOverall: false,
  isFlyNewChat: true,
  isFollowQuestion: false,
  isFunAi: false,
  un_stream: false,
  isAiSummary: false,
};

/** 上面这些字段的名字。`Object.keys` 只给 `string[]`，拿它索引 Agent 会退回 any。 */
type OptionalAgentField = keyof typeof OPTIONAL_AGENT_FIELDS;

const OPTIONAL_AGENT_KEYS = Object.keys(OPTIONAL_AGENT_FIELDS) as OptionalAgentField[];

const state = reactive<AppState>({
  ready: false,
  agents: [],
  currentAgent: null,
  messages: [],
  histories: [],
  settings: loadSettings(),
  loading: false,
  error: '',
  saveError: '',
  historyOpen: false,
  sidebarCollapsed: false,
  view: 'chat',
});

// 草稿只跟随当前进程，不能进入好友文档、同步、导出或 AI 工具。
type Draft = {
  agentId: string;
  text: string;
  imageMode: boolean;
  attachments: (Partial<ImageAttachment> & { id: string; url: string; name: string; loading?: boolean })[];
  pdf: { id: string; name: string; content: string; loading: boolean; truncated: boolean } | null;
  selection: string;
};
const drafts = reactive(new Map<string, Draft>());
function hasDraft(draft: Draft) {
  return Boolean(draft.text || draft.attachments.length || draft.pdf || draft.selection);
}
function draftFor(agentId: string, key: string) {
  if (!drafts.has(key)) drafts.set(key, { agentId, text: '', imageMode: false, attachments: [], pdf: null, selection: '' });
  return drafts.get(key)!;
}
const draftKey = computed(() => state.currentAgent?.chatId || state.currentAgent?._id || '');
const currentDraft = computed(() => draftFor(state.currentAgent?._id || '', draftKey.value));
const pendingDrafts = computed(() => [...drafts].filter(([, draft]) => hasDraft(draft)));
const unsentTopics = computed(() => {
  const saved = new Set(state.histories.map(item => item._id));
  return pendingDrafts.value.filter(([key]) => !saved.has(key));
});
watch(draftKey, (_, previous) => {
  const old = drafts.get(previous);
  if (old && !hasDraft(old)) drafts.delete(previous);
});

let abortController: AbortController | null = null;
let activeStream = 0;
let conversationEpoch = 0;
let lastChatTimestamp = 0;
let presetHidden = false;

function nextChatId(agentId: string): string {
  lastChatTimestamp = Math.max(Date.now(), lastChatTimestamp + 1);
  return `chat@${agentId}#${lastChatTimestamp}`;
}
const systemTheme: MediaQueryList | undefined = globalThis.matchMedia?.('(prefers-color-scheme: dark)');

// 历史文档里存着 presetPrefix 写进去的那条 system 指令，回填到界面时要去掉：
// 它由好友文档提供，不该出现在消息列表里。
async function historyMessages(id: string): Promise<ChatMessage[]> {
  const messages = await loadHistoryMessages(id);
  return clonePlain(messages[0]?.role === 'system' ? messages.slice(1) : messages) as ChatMessage[];
}

function initialMessages(agent: Agent | null): ChatMessage[] {
  const messages = clonePlain(agent?.params?.messages || []);
  return messages[0]?.role === 'system' ? messages.slice(1) : messages;
}

function presetPrefix(): ChatMessage[] {
  const preset = clonePlain(state.currentAgent?.params?.messages || []);
  return presetHidden ? preset : preset[0]?.role === 'system' ? preset.slice(0, 1) : [];
}

// 「临时调参」弹窗标题承诺的是「发起新话题后失效」，但直接改好友文档做不到这件事：之后
// 任何一次 saveAgent（哪怕只是点个置顶）都会把这份临时值顺手写进磁盘，而且换话题也不会退
// 回去。所以覆盖值单独存一份，只在组请求时合并进去，换话题、换好友、打开旧话题都清空。
const paramOverrides = reactive<ParamOverrides>({});

function setParamOverrides(next: ParamOverrides): void {
  Object.assign(paramOverrides, next);
}

function clearParamOverrides(): void {
  for (const key of Object.keys(paramOverrides) as (keyof ParamOverrides)[]) delete paramOverrides[key];
}

function overriddenParams(agent: Agent): Agent {
  // contextLength 挂在好友文档上而不是 params 里，合并时要摘掉，否则会被当成模型参数发出去
  const overrides: ParamOverrides = { ...paramOverrides };
  delete overrides.contextLength;
  if (!Object.keys(overrides).length) return agent;
  return { ...agent, params: { ...agent.params, ...overrides } };
}

function requestMessages(): ChatMessage[] {
  const size = Math.max(Number(paramOverrides.contextLength ?? state.currentAgent?.contextLength) || 16, 1) * 2;
  const messages = clonePlain(state.messages.slice(-size)) as ChatMessage[];
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content) && message.content.some((part) => part.imageRef)) {
      message.content = messageText(message);
    }
  }
  const prefix = String(state.currentAgent?.autoPrefix || '').trim();
  const lastUser = prefix ? messages.findLastIndex((message) => message.role === 'user') : -1;
  const target = lastUser >= 0 ? messages[lastUser] : undefined;
  if (target) target.content = withPrefix(target.content, prefix);
  return [...presetPrefix(), ...messages];
}

// 不在这里克隆：唯一的去向是 saveHistory，它内部的 stripImagesToFit 已经 clonePlain 过一遍。
// 带图会话每条消息都要多拷一份几百 KB 的 base64，白拷的代价不小。
function conversationMessages(): ChatMessage[] {
  return [...presetPrefix(), ...state.messages];
}

// loadHistories 会把所有会话文档（连同完整消息与 base64 图片）全部读出来再克隆一遍，
// 每发一条消息都跑一次的话，几十个带图会话就是每条消息读写好几 MB。改成原地增删。
function upsertHistory(history: History): void {
  const index = state.histories.findIndex((item) => item._id === history._id);
  if (index < 0) state.histories.push(history);
  else state.histories[index] = history;
  state.histories.sort((left, right) => right.sortKey - left.sortKey);
}

function dropHistories(match: (history: History) => boolean): void {
  state.histories = state.histories.filter((history) => !match(history));
}

// 退出插件（onPluginOut / pagehide）时会兜底存一次，可 uTools 里「按下 Esc 回主面板」
// 是个高频动作，而每次 saveHistory 都要把整段对话连同 base64 图片重新序列化、整文档写回。
// 正常路径上每改一次消息就已经存过了，所以记一个脏标记：没改过就什么都不做。
let unsavedMessages = false;

function touchMessages(): void {
  unsavedMessages = true;
}

// 消息列表被整体换成「库里那一份」（切好友、打开历史、同步拉取）时，内存和库是一致的，
// 没有待存的改动
function adoptStoredMessages(messages: ChatMessage[]): void {
  state.messages = messages;
  unsavedMessages = false;
}

function removeMessage(message: ChatMessage): void {
  const at = state.messages.indexOf(message);
  if (at < 0) return;
  state.messages.splice(at, 1);
  touchMessages();
}

function applyTheme(): void {
  const dark = state.settings.theme === 'dark' || (state.settings.theme === 'system' && systemTheme?.matches);
  state.settings.dark = Boolean(dark);
  const body = globalThis.document?.body;
  if (!body) return;
  body.classList.toggle('dark', state.settings.dark);
}

// 插件在 uTools 主面板里的高度由宿主控制，对应设置里的「插件高度」。
// 分离成独立窗口后 uTools 会忽略它。
// 两个名字都试一次：8.0 的接口叫 setExpandHeight，更早的客户端上只有拼错的 setExpendHeight。
// 之前只调旧名字，在 8.0 上是可选调用静默失败——这项设置拖了没反应也不报错。
function applyPluginHeight(): void {
  const height = Number(state.settings.windowHeight) || 660;
  (host.setExpandHeight ?? host.setExpendHeight)?.(height);
}

// 进入插件时的输入意图。seq 每次进入都 +1，输入框靠它聚焦；text 是匹配命令带进来的
// 选中文字（plugin.json 里的 over 类型指令），没有就是空串。
// 通用入口只预填；角色专属入口在发送前清掉预填，避免输入框再次出现已发送的文字。
const enterIntent = ref({ seq: 0, text: '' });
const AGENT_FEATURE_PREFIX = 'funchat-agent-';
let iconFontRefreshScheduled = false;

function scheduleIconFontFeatureRefresh(): void {
  if (iconFontRefreshScheduled || typeof document === 'undefined' || !document.fonts?.ready) return;
  iconFontRefreshScheduled = true;
  void document.fonts.ready.then(() => {
    if (isIconFontReady()) syncAgentFeatures();
  }).catch(() => {});
}

function syncAgentFeatures(): void {
  try {
    const enabled = state.agents.filter((agent) => agent.superPanel === true);
    const codes = new Set(enabled.map((agent) => `${AGENT_FEATURE_PREFIX}${agent._id}`));
    for (const feature of host.getFeatures()) {
      if (feature.code.startsWith(AGENT_FEATURE_PREFIX) && !codes.has(feature.code)) host.removeFeature(feature.code);
    }
    let needsFontRefresh = false;
    for (const agent of enabled) {
      if ((agent.avatar?.type === 'icon' || (!agent.avatar?.type && agent.avatar?.icon)) && !isIconFontReady()) {
        needsFontRefresh = true;
      }
      host.setFeature({
        code: `${AGENT_FEATURE_PREFIX}${agent._id}`,
        description: `用${agent.nickname}处理选中文字`,
        icon: buildAgentFeatureIcon(agent),
        cmds: [{ type: 'over', label: agent.nickname, minLength: 1, maxLength: 100_000 }],
      });
    }
    if (needsFontRefresh) scheduleIconFontFeatureRefresh();
  } catch (error) {
    state.error = `超级面板入口更新失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

// 只有 over（划词）带进来的 payload 才是用户想问的内容。敲关键字进来时 type 是 text、
// payload 是关键字本身（"funchat"），照着预填会往输入框里塞一句莫名的 "funchat"。
function intentTextOf(action: { type?: string; payload?: unknown } | undefined): string {
  if (action?.type !== 'over') return '';
  return typeof action.payload === 'string' ? action.payload : '';
}

// 同步拉到新文档后重读一遍。正在生成回复时直接跳过，否则会把流式写入的那条消息覆盖掉；
// 当前好友和正在看的话题要保住，不然用户会被莫名甩回第一个好友。
async function refreshFromSync(): Promise<void> {
  if (state.loading) return;
  const currentId = state.currentAgent?._id;
  const chatId = state.currentAgent?.chatId;
  // 同步前这条话题的版本号，用来判断远端是不是真改过它——没改就别换掉 state.messages，
  // 否则每次 onDbPull 都要把整屏消息重新渲染一遍
  const openRev = chatId ? state.histories.find((item) => item._id === chatId)?._rev : undefined;
  state.agents = await loadAgents();
  state.histories = await loadHistories();
  sortAgents();
  const current = state.agents.find((agent) => agent._id === currentId);
  if (current && chatId) current.chatId = chatId;
  for (const [key, draft] of drafts) {
    if (!state.agents.some(agent => agent._id === draft.agentId)) drafts.delete(key);
  }
  state.currentAgent = current || state.agents[0] || null;
  // 别的设备往同一条话题里追加了消息时，屏幕上这份是旧的；更要紧的是下一次
  // persistCurrentConversation 会拿这份旧的整条写回去，对面刚写的内容就没了。
  // 话题在别处被删掉的情况不动屏幕——正看着的内容不该凭空消失。
  const opened = chatId ? state.histories.find((item) => item._id === chatId) : undefined;
  if (!current) {
    adoptStoredMessages([]);
    presetHidden = Boolean(state.currentAgent);
    clearParamOverrides();
  } else if (opened && opened._rev !== openRev) {
    const messages = await historyMessages(opened._id);
    if (!state.loading && state.currentAgent?.chatId === opened._id) adoptStoredMessages(messages);
  }
  syncAgentFeatures();
}

function registerHostEvents(): void {
  const onPluginEnter = globalThis.window?.onFunchatEnter ?? host.onPluginEnter?.bind(host);
  onPluginEnter?.(async (action) => {
    const text = intentTextOf(action);
    const roleEntry = action.code.startsWith(AGENT_FEATURE_PREFIX);
    enterIntent.value = { seq: enterIntent.value.seq + 1, text: roleEntry ? '' : text };
    if (!text.trim()) return;
    if (!roleEntry) {
      state.view = 'chat';
      const draft = currentDraft.value;
      if (hasDraft(draft) || draft.imageMode) draft.selection = text;
      else draft.text = text;
      return;
    }
    state.view = 'chat';
    const agent = state.agents.find((item) => `${AGENT_FEATURE_PREFIX}${item._id}` === action.code && item.superPanel === true);
    if (!agent) {
      state.error = '此角色已删除或关闭超级面板入口，请重新选择。';
      return;
    }
    if (state.loading) {
      state.error = '正在生成回复，请等待完成或停止后，再从超级面板选择角色。';
      return;
    }
    if (!selectAgent(agent)) return;
    newConversation();
    await send(text);
  });
  // uTools 退出插件默认是「转后台」（isKill=false），不会触发 pagehide，
  // 流式回复途中退出整轮问答就丢了。和 App.vue 里的 pagehide 两头都挂上。
  host.onPluginOut?.(() => { persistCurrentConversation(); });
  // uTools 会在设备间同步插件文档。不监听的话，另一台机器上加的好友和话题在这里要重启插件
  // 才看得见，而且接着写同一份文档会直接撞 _rev 冲突。
  host.onDbPull?.(() => { void refreshFromSync(); });
}

function ownActivityAt(agent: Agent): number {
  return Number(agent.created_at) || Number(String(agent._id).slice(3)) || 0;
}

// 排序前把「好友 → 最近活跃时间」算成一张表。放在比较器里算的话，每次比较都要扫一遍
// 全部历史，整个排序就是 O(好友数 × log 好友数 × 历史数)；现在是各扫一遍。
function sortAgents(): void {
  const latest = new Map<string, number>();
  for (const history of state.histories) {
    const at = history.updatedAt || history.sortKey || 0;
    if (at > (latest.get(history.agentId) ?? 0)) latest.set(history.agentId, at);
  }
  const activity = new Map(state.agents.map((agent) => [
    agent._id,
    Math.max(ownActivityAt(agent), latest.get(agent._id) ?? 0),
  ]));
  state.agents.sort((left, right) => {
    if (Boolean(left.is_top) !== Boolean(right.is_top)) return left.is_top ? -1 : 1;
    return (activity.get(right._id) ?? 0) - (activity.get(left._id) ?? 0);
  });
}

async function init(): Promise<void> {
  drafts.clear();
  // 必须串行：loadAgents 开头会做一次性的旧数据搬迁，chat@ 文档也在搬迁范围内，
  // 并发读会漏掉刚搬进来的会话
  state.agents = await loadAgents();
  state.histories = await loadHistories();
  sortAgents();
  state.currentAgent = state.agents[0] || null;
  adoptStoredMessages([]);
  state.saveError = '';
  presetHidden = Boolean(state.currentAgent);
  applyTheme();
  applyPluginHeight();
  systemTheme?.addEventListener?.('change', applyTheme);
  // 不 await：模型元信息只用来把选择器里的裸 id 换成显示名、标出能量消耗、以及判断
  // 模型吃不吃图片。拉不到也不影响聊天，不该让它挡住首屏。
  void loadUtoolsModelInfo();
  // 官方文档：每个插件应用只需注册一次事件监听。init 只在 App 挂载时调用一次。
  syncAgentFeatures();
  registerHostEvents();
  state.ready = true;
}

/**
 * 整库被换掉之后（恢复备份）把界面重新对齐到磁盘上的数据。
 *
 * 和 refreshFromSync 的区别是「保不保住现场」：那边是别的设备同步过来几条文档，要尽量
 * 不动用户正在看的东西；这边是脚下的数据整个换了一份，当前好友、当前话题、设置全都可能
 * 已经不存在了，留着任何一样都是指向旧数据的悬空引用。所以这里是重走一遍 init 的加载部分
 * —— 不含 registerHostEvents（官方要求只注册一次）和模型元信息（和数据无关）。
 *
 * 先 stop()：恢复的瞬间可能正有一条流式回复在写，它写完会往已经不存在的话题里落盘。
 */
async function reload(): Promise<void> {
  conversationEpoch += 1;
  stop(false);
  drafts.clear();
  enterIntent.value = { seq: enterIntent.value.seq + 1, text: '' };
  clearParamOverrides();
  state.settings = loadSettings();
  state.agents = await loadAgents();
  state.histories = await loadHistories();
  sortAgents();
  state.currentAgent = state.agents[0] || null;
  adoptStoredMessages([]);
  state.saveError = '';
  presetHidden = Boolean(state.currentAgent);
  state.error = '';
  applyTheme();
  applyPluginHeight();
  syncAgentFeatures();
}

function selectAgent(agent: Agent | null | undefined, topic?: string): boolean {
  if (!agent || !stop()) return false;
  conversationEpoch += 1;
  clearParamOverrides();
  const key = topic ?? unsentTopics.value.findLast(([, draft]) => draft.agentId === agent._id)?.[0];
  if (key && key !== agent._id) agent.chatId = key;
  else delete agent.chatId;
  state.currentAgent = agent;
  presetHidden = Boolean(agent.chatId);
  adoptStoredMessages(presetHidden ? [] : initialMessages(agent));
  state.error = '';
  state.historyOpen = false;
  state.view = 'chat';
  return true;
}

function cycleAgent(step: number): void {
  if (state.agents.length < 2) return;
  const index = state.agents.findIndex((agent) => agent._id === state.currentAgent?._id);
  selectAgent(state.agents[(index + step + state.agents.length) % state.agents.length]);
}

function addAgent(values: AgentFormValues): void {
  const nickname = values.nickname.trim();
  const agent: Agent = {
    _id: `ai@${Date.now()}`,
    nickname,
    info: values.info.trim() || '自定义 AI 好友',
    content: values.content.trim() || `你好，我是${nickname}，需要帮助吗？`,
    avatar: clonePlain(values.avatar) || { type: 'icon', icon: 'icon-a1', color: '#0ca47f', text: nickname.slice(0, 1) },
    contextLength: Number(values.contextLength) || 16,
    autoPrefix: values.autoPrefix.trim(),
    superPanel: Boolean(values.superPanel),
    isFly: Boolean(values.isFly),
    isOverall: Boolean(values.isOverall),
    isFlyNewChat: values.isFlyNewChat !== false,
    isFollowQuestion: Boolean(values.isFollowQuestion),
    isFunAi: values.type === 'function',
    api_id: values.api_id || '',
    un_stream: Boolean(values.un_stream),
    callback: values.callback || '',
    isAiSummary: Boolean(values.isAiSummary),
    quick_questions: clonePlain(values.quick_questions || []),
    is_author: true,
    params: {
      ...(values.model.trim() ? { model: values.model.trim() } : {}),
      messages: [{ role: 'system', content: values.prompt.trim() }],
      temperature: Number(values.temperature),
      top_p: Number(values.top_p),
      presence_penalty: Number(values.presence_penalty),
      frequency_penalty: Number(values.frequency_penalty),
      max_tokens: Number(values.max_tokens) || 0,
      ...(values.paramsFunctions ? { functions: values.paramsFunctions } : {}),
    },
    created_at: String(Date.now()),
  };
  saveAgent(agent);
  state.agents.push(agent);
  sortAgents();
  selectAgent(agent);
  syncAgentFeatures();
}

function updateAgent(agent: Agent, values: AgentFormValues): void {
  const prompt = values.prompt.trim();
  const messages = clonePlain(agent.params?.messages || []);
  if (messages[0]?.role === 'system') messages[0].content = prompt;
  else if (prompt) messages.unshift({ role: 'system', content: prompt });

  const params: AgentParams = { ...agent.params, messages };
  if (values.model.trim()) params.model = values.model.trim();
  else delete params.model;
  writeOptionalParams(params, agent.params, values);
  if (values.paramsFunctions) params.functions = values.paramsFunctions;
  else delete params.functions;

  Object.assign(agent, {
    nickname: values.nickname.trim(),
    info: values.info.trim(),
    content: values.content.trim(),
    contextLength: Number(values.contextLength) || 16,
    params,
  });
  if (values.avatar) {
    agent.avatar = clonePlain(values.avatar);
  }

  // 键集被钉死成和 OPTIONAL_AGENT_FIELDS 一致：两边漏掉同一个字段才是无害的，
  // 只漏这一边会往文档里写 undefined，只漏那一边则是改了也存不下去。
  const incoming: Record<OptionalAgentField, string | boolean> = {
    autoPrefix: values.autoPrefix.trim(),
    superPanel: Boolean(values.superPanel),
    status: values.status || '',
    callback: values.callback || '',
    api_id: values.api_id || '',
    isFly: Boolean(values.isFly),
    isOverall: Boolean(values.isOverall),
    isFlyNewChat: values.isFlyNewChat !== false,
    isFollowQuestion: Boolean(values.isFollowQuestion),
    isFunAi: values.type === 'function',
    un_stream: Boolean(values.un_stream),
    isAiSummary: Boolean(values.isAiSummary),
  };
  // 按名字逐个写回。agent[key] 的 key 是联合类型，TS 会要求值同时是 string 和 boolean，
  // 这里取一个宽松视图绕过去——键集和取值范围已经由 incoming 的类型兜住了。
  const writable = agent as Record<OptionalAgentField, string | boolean>;
  for (const key of OPTIONAL_AGENT_KEYS) {
    if (key in agent || incoming[key] !== OPTIONAL_AGENT_FIELDS[key]) writable[key] = incoming[key];
    else delete agent[key];
  }
  const questions = clonePlain(values.quick_questions || []);
  if ('quick_questions' in agent || questions.length) agent.quick_questions = questions;
  else delete agent.quick_questions;

  saveAgent(agent);
  syncAgentFeatures();
}

function deleteAgent(agent: Agent): void {
  const index = state.agents.indexOf(agent);
  if (index < 0) return;
  if (state.currentAgent?._id === agent._id && !stop()) return;
  removeAgent(agent._id);
  for (const [key, draft] of drafts) if (draft.agentId === agent._id) drafts.delete(key);
  state.agents.splice(index, 1);
  syncAgentFeatures();
  dropHistories((history) => history.agentId === agent._id);
  if (state.currentAgent?._id !== agent._id) return;
  const next = state.agents[Math.max(0, index - 1)];
  if (next) {
    selectAgent(next);
    return;
  }
  state.currentAgent = null;
  conversationEpoch += 1;
  adoptStoredMessages([]);
  presetHidden = false;
  state.error = '';
}

function togglePin(agent: Agent): void {
  agent.is_top = !agent.is_top;
  saveAgent(agent);
  sortAgents();
}

function newConversation(): boolean {
  if (!stop()) return false;
  conversationEpoch += 1;
  clearParamOverrides();
  adoptStoredMessages([]);
  presetHidden = Boolean(state.currentAgent);
  if (state.currentAgent) state.currentAgent.chatId = nextChatId(state.currentAgent._id);
  state.historyOpen = false;
  return true;
}

/**
 * 发出一条用户消息。
 * @param text 输入框文字。
 * @param images 随消息一起发送的图片 data URL，可为空。
 * @returns 真的发出去了返回 `true`；内容为空或正在生成时返回 `false`。
 */
async function send(text: string, images: readonly string[] = []): Promise<boolean> {
  return sendContent(buildUserContent(text, images));
}

async function sendImage(prompt: string): Promise<boolean> {
  if (!prompt.trim() || state.loading || !state.currentAgent) return false;
  state.messages.push({ role: 'user', content: prompt.trim(), imageGeneration: true }, { role: 'assistant', content: '' });
  touchMessages();
  const assistantMessage = state.messages.at(-1) as ChatMessage;
  const streamId = ++activeStream;
  state.loading = true;
  state.error = '';
  abortController = new AbortController();
  try {
    const url = await generateImage(prompt.trim(), state.settings, abortController.signal);
    if (streamId === activeStream) assistantMessage.content = [
      { type: 'text', text: '已生成图片' },
      { type: 'image_url', image_url: { url }, imageRef: crypto.randomUUID() },
    ];
  } catch (error) {
    const failure = error as { name?: string; message?: string } | null;
    if (failure?.name === 'AbortError') {
      if (!assistantMessage.content) removeMessage(assistantMessage);
    } else if (streamId === activeStream) {
      state.error = failure?.message || String(error);
      assistantMessage.content = `请求失败：${state.error}`;
      assistantMessage.error = true;
    }
  } finally {
    if (streamId === activeStream) {
      state.loading = false;
      abortController = null;
      if (state.messages.includes(assistantMessage)) persistCurrentConversation();
    }
  }
  return true;
}

async function sendContent(content: ChatMessage['content']): Promise<boolean> {
  if (!hasContent(content) || state.loading || !state.currentAgent) return false;
  state.messages.push({ role: 'user', content }, { role: 'assistant', content: '' });
  touchMessages();
  const assistantMessage = state.messages.at(-1) as ChatMessage;
  const streamId = ++activeStream;
  state.loading = true;
  state.error = '';
  abortController = new AbortController();

  try {
    await streamChat({
      settings: state.settings,
      agent: overriddenParams(state.currentAgent),
      messages: requestMessages().slice(0, -1),
      signal: abortController.signal,
      onDelta: (chunk) => { if (streamId === activeStream) assistantMessage.content += chunk; },
    });
    if (streamId === activeStream && !assistantMessage.content) assistantMessage.content = '服务端没有返回内容。';
  } catch (error) {
    const failure = error as { name?: string; message?: string } | null;
    if (failure?.name === 'AbortError') {
      if (!assistantMessage.content) removeMessage(assistantMessage);
    } else if (streamId === activeStream) {
      state.error = failure?.message || String(error);
      assistantMessage.content = `请求失败：${state.error}`;
      assistantMessage.error = true;
    }
  } finally {
    if (streamId === activeStream) {
      state.loading = false;
      abortController = null;
      if (state.messages.includes(assistantMessage)) persistCurrentConversation();
    }
  }
  return true;
}

function stop(persist = true): boolean {
  if (!state.loading && !abortController) return persist ? persistCurrentConversation() : true;
  activeStream += 1;
  abortController?.abort();
  abortController = null;
  state.loading = false;
  const last = state.messages.at(-1);
  if (last?.role === 'assistant' && !messageText(last)) removeMessage(last);
  return persist ? persistCurrentConversation() : true;
}

function persistCurrentConversation(): boolean {
  if (!unsavedMessages) return true;
  if (!state.currentAgent || !state.messages.some((message) => message.role === 'user')) return true;
  const id = state.currentAgent.chatId || nextChatId(state.currentAgent._id);
  // 首条回复落盘时换成正式话题 ID，保住流式生成期间继续输入的下一条。
  if (!state.currentAgent.chatId) {
    const draft = drafts.get(state.currentAgent._id);
    if (draft) {
      drafts.set(id, draft);
      drafts.delete(state.currentAgent._id);
    }
    state.currentAgent.chatId = id;
  }
  const firstUser = state.messages.find((message) => message.role === 'user');
  const existing = state.histories.find((history) => history._id === id);
  try {
    upsertHistory(saveHistory({
      id,
      title: Array.from(messageText(firstUser)).slice(0, 20).join('') || '新话题',
      messages: conversationMessages(),
      favorite: existing?.isFavorite,
    }));
  } catch (error) {
    state.saveError = error instanceof Error ? error.message : '会话保存失败';
    return false;
  }
  state.saveError = '';
  // 生成中退出只保存了当前进度，完成或停止时还要写入最终回复。
  unsavedMessages = state.loading;
  sortAgents();
  return true;
}

async function openHistory(history: History): Promise<void> {
  const agent = state.agents.find((item) => item._id === history.agentId);
  if (!agent) return;
  if (!stop()) return;
  const epoch = ++conversationEpoch;
  // 正文先读出来再换屏：中途换好友、留着上一条话题的消息在那儿晾着，看着就像点错了
  const messages = await historyMessages(history._id);
  // 等待读库期间用户若又切了别的话题/好友，丢弃这次过期的回填
  if (epoch !== conversationEpoch) return;
  clearParamOverrides();
  state.currentAgent = agent;
  agent.chatId = history._id;
  adoptStoredMessages(messages);
  presetHidden = false;
  state.error = '';
  state.historyOpen = false;
  state.view = 'chat';
}

function deleteHistory(history: History): void {
  if (state.currentAgent?.chatId === history._id && !stop()) return;
  removeHistory(history._id);
  drafts.delete(history._id);
  dropHistories((item) => item._id === history._id);
  sortAgents();
  if (state.currentAgent?.chatId === history._id) newConversation();
}

function toggleFavorite(history: History): void {
  // 只动收藏位，正文一个字都不用重写
  try {
    upsertHistory(saveHistory({
      id: history._id,
      title: history.title || '',
      favorite: !history.isFavorite,
    }));
    state.saveError = '';
  } catch (error) {
    state.saveError = error instanceof Error ? error.message : '收藏状态保存失败';
  }
}

function deleteMessage(index: number): void {
  state.messages.splice(index, 1);
  touchMessages();
  persistCurrentConversation();
}

async function retryMessage(index: number): Promise<void> {
  if (state.loading || !state.currentAgent) return;
  const userIndex = state.messages.slice(0, index).findLastIndex((message) => message.role === 'user');
  if (userIndex < 0) return;
  // 原样重放：带图的问题要连图一起重发，不能只把文字取出来
  const original = clonePlain(state.messages[userIndex].content) as ChatMessage['content'];
  const imageGeneration = state.messages[userIndex].imageGeneration;
  const content = typeof original === 'string' ? original.trim() : original;
  if (!hasContent(content)) return;
  state.messages.splice(userIndex);
  touchMessages();
  if (imageGeneration) await sendImage(messageText({ content }));
  else await sendContent(content);
}

function updateSettings(next: Partial<Settings>): void {
  Object.assign(state.settings, next);
  // 线路可能被切换或删除，镜像字段要跟着走，否则 streamChat 还在用旧地址
  syncActiveRoute(state.settings);
  applyTheme();
  applyPluginHeight();
  saveSettings(state.settings);
}

function saveApiRoute(route: ApiRoute): void {
  const routes = state.settings.apiRoutes || [];
  const index = routes.findIndex((item) => item.id === route.id);
  if (index < 0) routes.push({ ...route, id: route.id || createRouteId() });
  else routes[index] = { ...routes[index], ...route };
  updateSettings({ apiRoutes: routes, activeRouteId: route.id || routes.at(-1)?.id || '' });
}

function removeApiRoute(routeId: string): void {
  const routes = (state.settings.apiRoutes || []).filter((route) => route.id !== routeId);
  // 删掉的正好是当前线路时，把 activeRouteId 清空，让 syncActiveRoute 退回第一条
  const activeRouteId = state.settings.activeRouteId === routeId ? '' : state.settings.activeRouteId;
  Object.assign(state.settings, { apiRoutes: routes, activeRouteId });
  if (!routes.length) Object.assign(state.settings, { baseUrl: '', apiKey: '', provider: 'openai' });
  updateSettings({});
}

function selectApiRoute(routeId: string): void {
  updateSettings({ activeRouteId: routeId });
}

// 当前线路拉回来的模型清单。好友自身用过的模型也并进来，
// 这样手动填过、或清单里已经下架的模型不会从选择器里消失。
const routeModels = computed(() => {
  const fetched = activeRoute(state.settings)?.models || [];
  const used = state.agents.map((agent) => agent.params?.model).filter(Boolean) as string[];
  return [...new Set([...fetched, ...used])];
});

// Token 数在标题栏和输入区一直显示着，而流式回复每来一个 chunk 就要把正在生成的那条消息
// 整段重新扫一遍（折叠空白、数汉字、算 UTF-8 字节），于是总开销是回复长度的平方：实测 5400
// 字要 256 ms，21600 字要 4633 ms——长回复光更新这个数字就能吃掉几秒主线程。
// 这个数字只是给人看的，没有任何逻辑依赖它，所以改成节流显示：变化后先立即算一次，之后最多
// 每 160 ms 一次，并总是补一次尾随计算。每次显示的值都还是整段精算的结果，只是不再逐 chunk 算。
const TOKEN_INTERVAL = 160;
const tokenCount = ref(estimateConversationTokens(state.messages));
let tokenCountAt = 0;
let tokenCountTimer: ReturnType<typeof setTimeout> | null = null;

function refreshTokenCount(): void {
  tokenCountTimer = null;
  tokenCountAt = Date.now();
  tokenCount.value = estimateConversationTokens(state.messages);
}

// getter 只取 content 的引用来建立依赖，不在这里扫内容——扫描本身才是要省掉的开销。
// 每次都返回新数组，所以任何一条消息的内容变动都会触发回调。
watch(() => state.messages.map((message) => message?.content), () => {
  const wait = TOKEN_INTERVAL - (Date.now() - tokenCountAt);
  if (wait > 0) {
    // 已经排过一次就不必再排，回调读的是届时的最新内容
    tokenCountTimer ||= setTimeout(refreshTokenCount, wait);
    return;
  }
  if (tokenCountTimer) clearTimeout(tokenCountTimer);
  refreshTokenCount();
});

const agentHistories = computed(() => state.histories.filter((history) => history.agentId === state.currentAgent?._id));
// 「还没配过线路」：uTools AI 不需要填任何东西，私有线路则地址和密钥一个都没有才算没配。
// ChatView（整屏引导）和 ChatComposer（token 计数要不要显示）判断的是同一件事，
// 以前两边各写了一遍一模一样的表达式。
const needsApiSetup = computed(() => state.settings.provider === 'utools'
  ? typeof host.ai !== 'function'
  : !state.settings.apiKey && !state.settings.baseUrl);
// 本次话题实际会用的模型：临时调参改过就显示改后的，界面上不能还停在好友自己的设置
const activeModel = computed(() => paramOverrides.model || state.currentAgent?.params?.model || state.settings.model || '');

export function useChatStore() {
  return {
    state,
    tokenCount,
    agentHistories,
    routeModels,
    activeModel,
    needsApiSetup,
    enterIntent,
    currentDraft,
    pendingDrafts,
    unsentTopics,
    hasDraft,
    paramOverrides,
    setParamOverrides,
    init,
    reload,
    selectAgent,
    cycleAgent,
    addAgent,
    updateAgent,
    deleteAgent,
    togglePin,
    newConversation,
    send,
    sendImage,
    stop: () => stop(),
    persistCurrentConversation,
    openHistory,
    deleteHistory,
    toggleFavorite,
    deleteMessage,
    retryMessage,
    updateSettings,
    saveApiRoute,
    removeApiRoute,
    selectApiRoute,
  };
}
