import { ChatMessage } from '../types';

export type CallHistoryOutcome =
  | 'no_answer'
  | 'declined'
  | 'busy'
  | 'connected_elsewhere'
  | 'cancelled'
  | 'completed';

export interface CallActivityMetadata {
  callId: string;
  mediaKind: 'audio' | 'video';
  outcome: CallHistoryOutcome;
  initiator: { id: string; nickname: string; avatar: string };
  callee: { id: string; nickname: string; avatar: string };
  durationSeconds?: number;
  endedReason?: string;
}

/**
 * Generate a deterministic v4 UUID for a call history message ID based on callId.
 */
export function deterministicCallHistoryMessageId(callId: string): string {
  const clean = (callId || 'default').trim();
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash << 5) - hash + clean.charCodeAt(i);
    hash |= 0;
  }
  const hex = Math.abs(hash).toString(16).padStart(8, '0');
  const h2 = (Math.abs(hash * 31) >>> 0).toString(16).padStart(8, '0');
  const h3 = (Math.abs(hash * 17) >>> 0).toString(16).padStart(8, '0');
  const h4 = (Math.abs(hash * 99) >>> 0).toString(16).padStart(8, '0');
  return `${hex.slice(0, 8)}-${h2.slice(0, 4)}-4${h3.slice(0, 3)}-a${h4.slice(0, 3)}-${(hex + h2).slice(0, 12)}`;
}

export function isCallActivityMetadata(val: unknown): val is CallActivityMetadata {
  if (!val || typeof val !== 'object') return false;
  const m = val as any;
  return (
    typeof m.callId === 'string' &&
    (m.mediaKind === 'audio' || m.mediaKind === 'video') &&
    typeof m.outcome === 'string'
  );
}

export function formatCallHistoryDuration(seconds?: number, language: 'en' | 'bn' = 'en'): string {
  const safe = Math.max(0, Math.floor(seconds || 0));
  if (safe === 0) return language === 'bn' ? '১ সেকেন্ড' : '1 sec';

  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;

  if (hours > 0) {
    if (language === 'bn') {
      return `${hours} ঘণ্টা ${remMins} মিনিট`;
    }
    return `${hours} hr ${remMins} min`;
  }

  if (mins > 0 && secs > 0) {
    if (language === 'bn') {
      return `${mins} মিনিট ${secs} সেকেন্ড`;
    }
    return `${mins} min ${secs} sec`;
  }

  if (mins > 0) {
    if (language === 'bn') {
      return `${mins} মিনিট`;
    }
    return mins === 1 ? '1 min' : `${mins} min`;
  }

  if (language === 'bn') {
    return `${secs} সেকেন্ড`;
  }
  return secs === 1 ? '1 sec' : `${secs} sec`;
}

export function formatCallHistoryText(
  meta: CallActivityMetadata,
  viewerUserId: string,
  language: 'en' | 'bn' = 'en',
  partnerFallbackNickname?: string
): string {
  const isInitiator = viewerUserId === meta.initiator.id;
  const partnerNickname = isInitiator
    ? meta.callee.nickname || partnerFallbackNickname || (language === 'bn' ? 'পার্টনার' : 'User')
    : meta.initiator.nickname || partnerFallbackNickname || (language === 'bn' ? 'কলার' : 'User');

  switch (meta.outcome) {
    case 'no_answer':
      if (isInitiator) {
        return language === 'bn' ? 'কোনো উত্তর নেই' : 'No answer';
      }
      return language === 'bn' ? 'মিসড কল' : 'Missed call';

    case 'declined':
      if (isInitiator) {
        return language === 'bn' ? 'কল প্রত্যাখ্যাত হয়েছে' : 'Call declined';
      }
      return language === 'bn' ? 'কল প্রত্যাখ্যান করেছেন' : 'Declined call';

    case 'busy':
    case 'connected_elsewhere':
      if (isInitiator) {
        return language === 'bn'
          ? `${partnerNickname} ব্যস্ত আছেন`
          : `${partnerNickname} is busy`;
      }
      return language === 'bn' ? 'ইনকামিং কল প্রত্যাখ্যাত — ব্যস্ত' : 'Incoming call declined — busy';

    case 'cancelled':
      return language === 'bn' ? 'কল বাতিল করা হয়েছে' : 'Call cancelled';

    case 'completed': {
      const durStr = formatCallHistoryDuration(meta.durationSeconds, language);
      const isVideo = meta.mediaKind === 'video';
      if (language === 'bn') {
        return isVideo ? `ভিডিও কল · ${durStr}` : `অডিও কল · ${durStr}`;
      }
      return isVideo ? `Video call · ${durStr}` : `Audio call · ${durStr}`;
    }

    default:
      return language === 'bn' ? 'কল সম্পন্ন হয়েছে' : 'Call ended';
  }
}

export function getCallHistoryNeutralContent(meta: CallActivityMetadata, language: 'en' | 'bn' = 'en'): string {
  const isVideo = meta.mediaKind === 'video';
  const durStr = formatCallHistoryDuration(meta.durationSeconds, language);
  switch (meta.outcome) {
    case 'no_answer':
      return language === 'bn' ? 'মিসড কল / উত্তর মেলেনি' : 'Missed call (No answer)';
    case 'declined':
      return language === 'bn' ? 'কল প্রত্যাখ্যাত' : 'Call declined';
    case 'busy':
    case 'connected_elsewhere':
      return language === 'bn' ? 'লাইন ব্যস্ত' : 'Line busy';
    case 'cancelled':
      return language === 'bn' ? 'কল বাতিল করা হয়েছে' : 'Call cancelled';
    case 'completed':
      return language === 'bn'
        ? (isVideo ? `ভিডিও কল · ${durStr}` : `অডিও কল · ${durStr}`)
        : (isVideo ? `Video call · ${durStr}` : `Audio call · ${durStr}`);
    default:
      return language === 'bn' ? 'কল ইভেন্ট' : 'Call event';
  }
}

export function sortMessagesChronologically(messages: ChatMessage[]): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length <= 1) return messages;
  const unique = Array.from(new Map(messages.map((m) => [m.id, m])).values());
  return unique.sort((a, b) => {
    const tA = a.timestamp ? Date.parse(a.timestamp) : 0;
    const tB = b.timestamp ? Date.parse(b.timestamp) : 0;
    return (Number.isFinite(tA) ? tA : 0) - (Number.isFinite(tB) ? tB : 0);
  });
}
