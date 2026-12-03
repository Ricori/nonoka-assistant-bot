import { segment, type GroupMemberChangeNoticeEvent, type Quotable } from 'qq-official-bot';
import { sendGroupMessages } from '@/core/bot';
import { config } from '@/core/config';
import { logInfo, logWarn } from '@/core/logger';

const EVENT_DEDUP_TTL_MS = 10 * 60 * 1000;
const handledEventIds = new Map<string, number>();

const MESSAGE_LIMIT_CODES = new Set([40034005, 40034100, 40034128]);
const MARKDOWN_REJECT_CODES = new Set([
  22006,
  304036,
  340069,
  40034008,
  40034009,
  40034010,
  40034011,
  40034012,
  40034124,
  40034127,
]);

function readPlatformError(err: unknown): { code?: number; message: string } {
  const data = (err as { response?: { data?: unknown } })?.response?.data;
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  const rawCode = record?.code ?? record?.err_code;
  const code = typeof rawCode === 'number'
    ? rawCode
    : typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : undefined;
  const rawMessage = record?.message ?? record?.err_msg ?? record?.msg;
  const message = typeof rawMessage === 'string' && rawMessage.trim()
    ? rawMessage.trim()
    : err instanceof Error && err.message
      ? err.message
      : 'send failed';
  const wrapped = code === undefined ? message.match(/code\((\d+)\)/) : undefined;
  return { code: code ?? (wrapped ? Number(wrapped[1]) : undefined), message };
}

function isMarkdownRejection(err: unknown): boolean {
  const info = readPlatformError(err);
  if (info.code !== undefined && MESSAGE_LIMIT_CODES.has(info.code)) return false;
  if (/40034005|40034100|40034128|msg limit|message limit|频控/i.test(info.message)) return false;
  if (info.code !== undefined && MARKDOWN_REJECT_CODES.has(info.code)) return true;
  return /markdown|不允许发送原生/i.test(info.message);
}

function markEventHandled(eventId?: string): boolean {
  if (!eventId) return true;
  const now = Date.now();
  if (handledEventIds.size > 200) {
    for (const [id, ts] of handledEventIds) {
      if (now - ts > EVENT_DEDUP_TTL_MS) handledEventIds.delete(id);
    }
  }
  const prev = handledEventIds.get(eventId);
  if (prev !== undefined && now - prev <= EVENT_DEDUP_TTL_MS) {
    return false;
  }
  handledEventIds.set(eventId, now);
  return true;
}

function stripAtPlaceholder(template: string): string {
  return template
    .replace(/\{at\}/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s+/, ''))
    .join('\n')
    .trim();
}

export interface RenderedWelcomeMessage {
  useMarkdown: boolean;
  markdown?: string;
  plainText: string;
}

export function renderWelcomeMessage(template: string, memberOpenId?: string): RenderedWelcomeMessage {
  const trimmed = template.trim();
  const hasAt = trimmed.includes('{at}');
  const plainText = hasAt ? stripAtPlaceholder(trimmed) : trimmed;

  if (!trimmed) {
    return { useMarkdown: false, plainText: '' };
  }

  const markdown = hasAt
    ? (memberOpenId
      ? trimmed.replace(/\{at\}/g, `<qqbot-at-user id="${memberOpenId}" />`)
      : plainText)
    : trimmed;

  return {
    useMarkdown: true,
    markdown,
    plainText: plainText || trimmed.replace(/\{at\}/g, '').trim(),
  };
}

export interface SendWelcomeOptions {
  memberOpenId?: string;
  eventId?: string;
  msgId?: string;
}

export async function sendWelcomeMessage(
  groupId: string,
  template: string,
  options: SendWelcomeOptions = {},
) {
  const rendered = renderWelcomeMessage(template, options.memberOpenId);
  if (!rendered.plainText && !rendered.markdown) {
    return { total: 0, sent: 0, failed: 0, error: undefined, format: 'text' as const };
  }

  const source: Quotable | undefined = options.msgId
    ? { id: options.msgId }
    : options.eventId
      ? { event_id: options.eventId }
      : undefined;

  if (rendered.useMarkdown && rendered.markdown) {
    let result = await sendGroupMessages(groupId, [segment.markdown(rendered.markdown)], source);
    if (result.failed > 0 && isMarkdownRejection(result.error) && rendered.plainText) {
      const info = readPlatformError(result.error);
      logWarn('Welcome', `Markdown 欢迎语被拒绝 code=${info.code ?? '-'} group_openid=${groupId}，降级为纯文本: ${info.message}`);
      result = await sendGroupMessages(groupId, [rendered.plainText], source);
      return { ...result, format: 'text' as const };
    }
    return { ...result, format: 'markdown' as const };
  }

  const result = await sendGroupMessages(groupId, [rendered.plainText], source);
  return { ...result, format: 'text' as const };
}

/** 处理新成员入群事件（GROUP_MEMBER_ADD / notice.group.member.increase） */
export async function handleGroupMemberIncrease(event: GroupMemberChangeNoticeEvent): Promise<boolean> {
  if (!config.welcome.enable) return false;
  const groupId = event.group_id;
  if (!groupId) return false;

  const template = config.welcome.groups[groupId]?.trim();
  if (!template) return false;

  if (!markEventHandled(event.event_id)) {
    logInfo('Welcome', `跳过重复入群事件 group_openid=${groupId} event_id=${event.event_id}`);
    return false;
  }

  const memberOpenId = event.user_id || event.user_openid;
  logInfo(
    'Welcome',
    `新成员入群 group_openid=${groupId} member_openid=${memberOpenId || '-'} event_id=${event.event_id || '-'}`,
  );

  const result = await sendWelcomeMessage(groupId, template, {
    memberOpenId,
    eventId: event.event_id,
  });

  if (result.failed > 0) {
    const info = readPlatformError(result.error);
    logWarn('Welcome', `发送欢迎语失败 group_openid=${groupId} code=${info.code ?? '-'}: ${info.message}`);
    return false;
  }

  logInfo('Welcome', `已发送入群欢迎语 group_openid=${groupId} format=${result.format} passive=${event.event_id ? 'yes' : 'no'}`);
  return result.sent > 0;
}
