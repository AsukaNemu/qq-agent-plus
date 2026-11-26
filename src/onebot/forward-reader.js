import { expandForwardNodes, forwardIdFromData, forwardNodes, FORWARD_PLACEHOLDER } from './onebot.js';

// 合并转发的读取：优先使用 QQ 已返回的内容或资源 ID，再兼容仅支持 message_id 的适配器。
//
// 为什么要走资源 id（2026-09-21，SnowLuma v1.14.15 实测）：新收到的转发卡片用
// get_forward_msg({ message_id }) 查会返回 `retcode=100 download forward message
// payload is empty`，用卡片里的资源 id 查才能拿到内容。资源 id 从当前事件或 get_msg
// 现取，所以是新鲜的；存档里存的是消息 id（资源 id 会过期，不能存）。
//
// 但老适配器/老版本只认 message_id，所以资源 id 这条路失败（报错或空结果）时一律
// 回落 message_id —— 回落也失败才把错误抛出去，不至于把能读的场景读坏。
const MAX_RESOURCE_READS = 8;
const LEGACY_EXPANSION = /^\[合并转发 共\s*\d+\s*条\]/u;
const INCOMPLETE_FORWARD = /\[(?:合并转发聊天记录|转发消息[^\]\n]*)\]|还有\s*\d+\s*条未展开/u;

export function legacyForwardState(text) {
  if (!LEGACY_EXPANSION.test(text)) return null;
  return INCOMPLETE_FORWARD.test(text) ? 'incomplete' : 'complete';
}

export function withForwardPreview(text, preview) {
  if (LEGACY_EXPANSION.test(text) || !text.includes(FORWARD_PLACEHOLDER)) return preview;
  const comment = text.replace(FORWARD_PLACEHOLDER, '').trim();
  return comment ? `${preview}\n转发附言：${comment}` : preview;
}

/**
 * @param onebot  OneBot 客户端（只用它的 call）
 * @param messageId  转发卡片自己的 QQ 消息 id（存档里那个 #数字）
 * @param segments  可选：收消息时的原始段数组，有就直接从里面取资源 id
 */
export async function readForwardMessages(onebot, messageId, segments, { signal } = {}) {
  let message = segments;
  if (!Array.isArray(message)) {
    // 工具路径（读存档）只给了消息 id：get_msg 取回卡片拿到资源 id。
    // 取不到不算错误 —— 老适配器可能不支持 get_msg，直接走下面的兼容路径。
    try {
      const result = await onebot.call('get_msg', { message_id: Number(messageId) }, 15000, signal);
      message = result?.message ?? result?.data?.message;
    } catch { signal?.throwIfAborted(); /* 兼容路径见文件头 */ }
  }
  const card = Array.isArray(message) ? message.find((segment) => segment?.type === 'forward') : null;
  const inline = forwardNodes(card?.data);
  if (inline.length) return inline;
  const id = forwardIdFromData(card?.data);
  if (id) {
    try {
      const messages = forwardNodes(await onebot.call('get_forward_msg', { id }, 15000, signal));
      if (messages.length) return messages;
    } catch { signal?.throwIfAborted(); /* 回落 message_id */ }
  }
  return forwardNodes(await onebot.call('get_forward_msg', { message_id: Number(messageId) }, 15000, signal));
}

export async function readForwardArchive(onebot, messageId, segments, { signal } = {}) {
  const deadline = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const nodes = await readForwardMessages(onebot, messageId, segments, { signal: requestSignal });
  const resources = new Map();
  async function readNested(id) {
    if (resources.has(id)) return resources.get(id);
    if (resources.size >= MAX_RESOURCE_READS || requestSignal.aborted) return [];
    let messages = [];
    try {
      messages = forwardNodes(await onebot.call('get_forward_msg', { id }, 3000, requestSignal));
    } catch {
      signal?.throwIfAborted();
    }
    resources.set(id, messages);
    return messages;
  }
  const expanded = await expandForwardNodes(nodes, { readNested, signal });
  return expanded?.archive ?? null;
}
