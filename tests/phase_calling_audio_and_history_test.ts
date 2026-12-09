import assert from 'node:assert';
import { createCallAudioController } from '../src/lib/callAudio';
import {
  deterministicCallHistoryMessageId,
  formatCallHistoryDuration,
  formatCallHistoryText,
  sortMessagesChronologically,
  CallActivityMetadata,
} from '../src/lib/callHistory';

console.log('Running Phase 1B Calling Audio & Persistent Call History Tests...');

// 1. Audio Controller Repeat & Stop Tests
let currentTime = 0;
const mockAudioContext = {
  get current() {
    return {
      state: 'running',
      currentTime,
      destination: {},
      createGain: () => ({
        gain: { value: 1, setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => {},
      }),
      createOscillator: () => ({
        type: 'sine',
        frequency: { value: 440, setValueAtTime: () => {} },
        connect: () => {},
        start: () => {},
        stop: () => {},
      }),
      close: async () => {},
    };
  },
};

const controller = createCallAudioController({
  createAudioContext: () => mockAudioContext.current,
});

controller.startCallerTune('call-1', 'default');
assert.strictEqual(controller.getState().mode, 'caller_tune', 'Caller tune should start in caller_tune mode');
controller.stopAll();
assert.strictEqual(controller.getState().mode, 'idle', 'Caller tune should stop immediately on stopAll');

controller.startRingtone('call-2', 'off');
assert.strictEqual(controller.getState().mode, 'idle', 'Off ringtone preset should remain silent');

controller.startRingtone('call-2', 'default');
assert.strictEqual(controller.getState().mode, 'ringtone', 'Default ringtone should start in ringtone mode');
controller.stopAll();
assert.strictEqual(controller.getState().mode, 'idle', 'Ringtone should stop on stopAll');
controller.dispose();

// 2. Call History Deterministic ID Test
const callId = '123e4567-e89b-12d3-a456-426614174000';
const id1 = deterministicCallHistoryMessageId(callId);
const id2 = deterministicCallHistoryMessageId(callId);
assert.strictEqual(id1, id2, 'Deterministic call history IDs must be stable');
assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'Must be valid UUID');

// 3. Duration Formatting Test
assert.strictEqual(formatCallHistoryDuration(8, 'en'), '8 sec');
assert.strictEqual(formatCallHistoryDuration(60, 'en'), '1 min');
assert.strictEqual(formatCallHistoryDuration(155, 'en'), '2 min 35 sec');
assert.strictEqual(formatCallHistoryDuration(728, 'en'), '12 min 8 sec');
assert.strictEqual(formatCallHistoryDuration(8, 'bn'), '8 সেকেন্ড');
assert.strictEqual(formatCallHistoryDuration(60, 'bn'), '1 মিনিট');

// 4. Role-Aware Text Formatting Test
const meta: CallActivityMetadata = {
  callId: 'call-100',
  mediaKind: 'audio',
  outcome: 'no_answer',
  initiator: { id: 'user-a', nickname: 'Alice', avatar: '👩' },
  callee: { id: 'user-b', nickname: 'Bob', avatar: '👨' },
};

assert.strictEqual(formatCallHistoryText(meta, 'user-a', 'en'), 'No answer');
assert.strictEqual(formatCallHistoryText(meta, 'user-a', 'bn'), 'কোনো উত্তর নেই');
assert.strictEqual(formatCallHistoryText(meta, 'user-b', 'en'), 'Missed call');
assert.strictEqual(formatCallHistoryText(meta, 'user-b', 'bn'), 'মিসড কল');

const completedMeta: CallActivityMetadata = {
  callId: 'call-101',
  mediaKind: 'video',
  outcome: 'completed',
  initiator: { id: 'user-a', nickname: 'Alice', avatar: '👩' },
  callee: { id: 'user-b', nickname: 'Bob', avatar: '👨' },
  durationSeconds: 155,
};
assert.strictEqual(formatCallHistoryText(completedMeta, 'user-a', 'en'), 'Video call · 2 min 35 sec');
assert.strictEqual(formatCallHistoryText(completedMeta, 'user-a', 'bn'), 'ভিডিও কল · 2 মিনিট 35 সেকেন্ড');

// 5. Chronological Sorting Test
const now = Date.now();
const msgs = [
  { id: 'm3', conversationId: 'c1', senderId: 'u1', senderNickname: 'A', senderAvatar: '👤', content: 'Later', timestamp: new Date(now + 2000).toISOString(), status: 'delivered' as const },
  { id: 'm1', conversationId: 'c1', senderId: 'u1', senderNickname: 'A', senderAvatar: '👤', content: 'Hello', timestamp: new Date(now).toISOString(), status: 'delivered' as const },
  { id: 'm2', conversationId: 'c1', senderId: 'system', senderNickname: 'System', senderAvatar: '🤖', content: 'Audio call · 1 min', timestamp: new Date(now + 1000).toISOString(), isSystem: true, status: 'delivered' as const },
];

const sorted = sortMessagesChronologically(msgs);
assert.strictEqual(sorted[0].id, 'm1');
assert.strictEqual(sorted[1].id, 'm2');
assert.strictEqual(sorted[2].id, 'm3');

console.log('ALL PHASE 1B CALLING AUDIO & HISTORY TESTS PASSED SUCCESSFULLY!');
