/**
 * ChatLustora — Smart In-Chat Calling Integration Regression Suite
 *
 * Verifies all 13 required Phase 6 scenarios:
 *  1. Outgoing audio call initiated from a private chat appears inside that exact chat window.
 *  2. Outgoing video call appears inside that exact chat window.
 *  3. Incoming audio call appears inside the matching chat window.
 *  4. Incoming video call appears inside the matching chat window.
 *  5. Incoming call without an open matching window uses the global fallback.
 *  6. No duplicate global and in-chat call UI.
 *  7. Closing a chat window does not disconnect an active call.
 *  8. Reopening the chat restores its call UI.
 *  9. Switching between two chat windows does not misplace the call.
 * 10. Accept, decline, cancel and end actions work through the existing call handlers.
 * 11. Remote and local video streams remain correctly attached.
 * 12. Guest audio/video restrictions remain unchanged.
 * 13. Existing full-screen fallback still works.
 */

import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveMatchingChatHostId,
  deriveCallPresentationOwnership,
  ChatCallHostRegistration,
} from '../src/context/CallContext';
import { InChatCallPanel } from '../src/components/chat/InChatCallPanel';
import {
  evaluateOutgoingCallGate,
  evaluateIncomingCallAcceptGate,
} from '../src/lib/callingPreferences';
import { CallSessionData } from '../src/types';

let total = 0;
let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string) {
  total++;
  if (condition) {
    passed++;
    console.log(`✅ [PASSED] ${label}`);
  } else {
    failed++;
    console.error(`❌ [FAILED] ${label}${detail ? ` — ${detail}` : ''}`);
    process.exitCode = 1;
  }
}

const USER_ALICE = '11111111-1111-4111-8111-111111111111';
const USER_BOB = '22222222-2222-4222-8222-222222222222';
const USER_CAROL = '33333333-3333-4333-8333-333333333333';
const CONV_AB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONV_AC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeCall(overrides: Partial<CallSessionData> = {}): CallSessionData {
  return {
    callId: 'call_001',
    conversationId: CONV_AB,
    initiator: { id: USER_ALICE, nickname: 'Alice', avatar: '👤', isGuest: false },
    callee: { id: USER_BOB, nickname: 'Bob', avatar: '⚡', isGuest: false },
    mediaKind: 'audio',
    status: 'ringing',
    startedAt: Date.now(),
    ...overrides,
  };
}

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

async function runTests() {
  console.log('=== ChatLustora Smart In-Chat Calling Integration Tests ===\n');

  const callContextSrc = readSrc('src/context/CallContext.tsx');
  const paneSrc = readSrc('src/components/chat/PrivateChatPane.tsx');
  const floatingMgrSrc = readSrc('src/components/chat/FloatingChatManager.tsx');
  const privateChatCtxSrc = readSrc('src/context/PrivateChatContext.tsx');
  const inChatPanelSrc = readSrc('src/components/chat/InChatCallPanel.tsx');

  const hostAB: ChatCallHostRegistration = {
    hostId: 'host_ab',
    conversationId: CONV_AB,
    resolvedConversationId: CONV_AB,
    partnerId: USER_BOB,
  };
  const hostAC: ChatCallHostRegistration = {
    hostId: 'host_ac',
    conversationId: CONV_AC,
    resolvedConversationId: CONV_AC,
    partnerId: USER_CAROL,
  };

  // -------------------------------------------------------------------------
  // 1 & 2. Outgoing Audio & Video Calls from Private Chat -> exact window
  // -------------------------------------------------------------------------
  const outgoingAudioCall = makeCall({ mediaKind: 'audio', status: 'ringing' });
  const ownershipOutAudio = deriveCallPresentationOwnership({
    hosts: [hostAB, hostAC],
    incomingCall: null,
    activeCall: outgoingAudioCall,
    callStatus: 'ringing',
    callPresentation: 'in_chat',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });

  assert(
    ownershipOutAudio.activeOwnerHostId === 'host_ab' &&
      !ownershipOutAudio.shouldRenderGlobalMinimized &&
      !ownershipOutAudio.shouldRenderGlobalFullscreen &&
      !ownershipOutAudio.shouldRenderGlobalIncoming,
    '1. Outgoing audio call in private chat is owned by exact window host_ab with zero global UI'
  );

  const outgoingVideoCall = makeCall({ mediaKind: 'video', status: 'ringing' });
  const ownershipOutVideo = deriveCallPresentationOwnership({
    hosts: [hostAB, hostAC],
    incomingCall: null,
    activeCall: outgoingVideoCall,
    callStatus: 'ringing',
    callPresentation: 'in_chat',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });

  assert(
    ownershipOutVideo.activeOwnerHostId === 'host_ab' &&
      !ownershipOutVideo.shouldRenderGlobalMinimized &&
      !ownershipOutVideo.shouldRenderGlobalFullscreen,
    '2. Outgoing video call in private chat is owned by exact window host_ab'
  );

  assert(
    paneSrc.includes("presentationMode: 'in_chat'") &&
      paneSrc.includes('conversationId: activeConversationId || conversationId'),
    '2b. PrivateChatPane initiates calls with presentationMode: in_chat and exact conversationId'
  );

  // -------------------------------------------------------------------------
  // 3 & 4. Incoming Audio & Video Calls appear in matching chat window
  // -------------------------------------------------------------------------
  const incomingAudioCall = makeCall({
    callId: 'call_in_aud',
    mediaKind: 'audio',
    initiator: { id: USER_BOB, nickname: 'Bob', avatar: '⚡', isGuest: false },
    callee: { id: USER_ALICE, nickname: 'Alice', avatar: '👤', isGuest: false },
    conversationId: CONV_AB,
  });
  const ownershipInAudio = deriveCallPresentationOwnership({
    hosts: [hostAB, hostAC],
    incomingCall: incomingAudioCall,
    activeCall: null,
    callStatus: 'idle',
    callPresentation: 'fullscreen',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipInAudio.incomingOwnerHostId === 'host_ab' &&
      !ownershipInAudio.shouldRenderGlobalIncoming,
    '3. Incoming audio call renders inside matching host_ab window and suppresses global incoming banner'
  );

  const incomingVideoCall = makeCall({
    callId: 'call_in_vid',
    mediaKind: 'video',
    initiator: { id: USER_BOB, nickname: 'Bob', avatar: '⚡', isGuest: false },
    callee: { id: USER_ALICE, nickname: 'Alice', avatar: '👤', isGuest: false },
    conversationId: CONV_AB,
  });
  const ownershipInVideo = deriveCallPresentationOwnership({
    hosts: [hostAB, hostAC],
    incomingCall: incomingVideoCall,
    activeCall: null,
    callStatus: 'idle',
    callPresentation: 'fullscreen',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipInVideo.incomingOwnerHostId === 'host_ab' &&
      !ownershipInVideo.shouldRenderGlobalIncoming,
    '4. Incoming video call renders inside matching host_ab window and suppresses global incoming banner'
  );

  // Also test resolvedConversationId matching when window started with legacy conv_ format
  const legacyHostAB: ChatCallHostRegistration = {
    hostId: 'host_legacy_ab',
    conversationId: `conv_${USER_ALICE}_${USER_BOB}`,
    resolvedConversationId: CONV_AB,
    partnerId: USER_BOB,
  };
  assert(
    resolveMatchingChatHostId([legacyHostAB], incomingVideoCall, USER_ALICE) === 'host_legacy_ab',
    '4b. Matching succeeds via resolvedConversationId when window initially used legacy conv_ ID'
  );

  // -------------------------------------------------------------------------
  // 5. Incoming call without open matching window uses global fallback
  // -------------------------------------------------------------------------
  const ownershipNoMatch = deriveCallPresentationOwnership({
    hosts: [hostAC], // Only Carol's chat is open, not Bob's
    incomingCall: incomingVideoCall,
    activeCall: null,
    callStatus: 'idle',
    callPresentation: 'fullscreen',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipNoMatch.incomingOwnerHostId === null &&
      ownershipNoMatch.shouldRenderGlobalIncoming === true,
    '5. Incoming call without matching open chat window activates global fallback banner'
  );

  // -------------------------------------------------------------------------
  // 6. No duplicate global and in-chat call UI
  // -------------------------------------------------------------------------
  const ownershipActiveInChatWithModalFlag = deriveCallPresentationOwnership({
    hosts: [hostAB],
    incomingCall: null,
    activeCall: makeCall({ status: 'active' }),
    callStatus: 'active',
    callPresentation: 'in_chat',
    isCallModalOpen: true, // Even if modal flag were stale true, in_chat owner wins without duplicates
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipActiveInChatWithModalFlag.activeOwnerHostId === 'host_ab' &&
      !ownershipActiveInChatWithModalFlag.shouldRenderGlobalFullscreen &&
      !ownershipActiveInChatWithModalFlag.shouldRenderGlobalMinimized &&
      !ownershipActiveInChatWithModalFlag.shouldRenderGlobalIncoming,
    '6. Global fullscreen, minimized, and incoming overlays remain suppressed while owned in-chat'
  );

  // Multiple hosts for same convId (defensive check): only a single owner hostId is returned
  const duplicateHostAB: ChatCallHostRegistration = {
    hostId: 'host_ab_second',
    conversationId: CONV_AB,
    partnerId: USER_BOB,
  };
  const singleWinner = resolveMatchingChatHostId([hostAB, duplicateHostAB], outgoingAudioCall, USER_ALICE);
  assert(
    singleWinner === 'host_ab',
    '6b. Multiple registered hosts resolve strictly to one deterministic owner hostId'
  );

  // -------------------------------------------------------------------------
  // 7 & 8. Closing/minimizing chat keeps call active & hands off to fallback;
  //        reopening restores in-chat call UI
  // -------------------------------------------------------------------------
  const ownershipAfterWindowClosed = deriveCallPresentationOwnership({
    hosts: [], // PrivateChatPane unmounted when minimized or closed
    incomingCall: null,
    activeCall: makeCall({ mediaKind: 'video', status: 'active' }),
    callStatus: 'active',
    callPresentation: 'in_chat',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipAfterWindowClosed.activeOwnerHostId === null &&
      ownershipAfterWindowClosed.shouldRenderGlobalMinimized === true &&
      !ownershipAfterWindowClosed.shouldRenderGlobalFullscreen,
    '7. Unmounting/closing/minimizing PrivateChatPane preserves call and activates global fallback'
  );

  assert(
    !privateChatCtxSrc.includes('endCall') &&
      !privateChatCtxSrc.includes('endCurrentCall') &&
      !privateChatCtxSrc.includes('cleanupPeerConnection'),
    '7b. PrivateChatContext closeChat/minimizeChat never terminates active calls or WebRTC connections'
  );

  const ownershipAfterWindowReopened = deriveCallPresentationOwnership({
    hosts: [{ hostId: 'host_ab_reopened', conversationId: CONV_AB, partnerId: USER_BOB }],
    incomingCall: null,
    activeCall: makeCall({ mediaKind: 'video', status: 'active' }),
    callStatus: 'active',
    callPresentation: 'in_chat',
    isCallModalOpen: false,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipAfterWindowReopened.activeOwnerHostId === 'host_ab_reopened' &&
      !ownershipAfterWindowReopened.shouldRenderGlobalMinimized &&
      !ownershipAfterWindowReopened.shouldRenderGlobalFullscreen,
    '8. Reopening matching chat window restores in-chat call ownership and suppresses global fallback'
  );

  // -------------------------------------------------------------------------
  // 9. Switching between two chat windows does not transfer/misplace the call
  // -------------------------------------------------------------------------
  const ownerDuringSwitchToCarol = resolveMatchingChatHostId(
    [hostAC], // User switched maximized tab from Bob (CONV_AB) to Carol (CONV_AC)
    makeCall({ conversationId: CONV_AB, status: 'active' }),
    USER_ALICE
  );
  assert(
    ownerDuringSwitchToCarol === null,
    '9. Switching to Carol chat window (CONV_AC) never displays Bob call (CONV_AB)'
  );

  const ownerWrongConvSamePartner = resolveMatchingChatHostId(
    [{ hostId: 'host_other_conv', conversationId: CONV_AC, partnerId: USER_BOB }],
    makeCall({ conversationId: CONV_AB, status: 'active' }),
    USER_ALICE
  );
  assert(
    ownerWrongConvSamePartner === null,
    '9b. Strict conversationId matching prevents cross-conversation call leakage'
  );

  // -------------------------------------------------------------------------
  // 10 & 11. InChatCallPanel renders all required controls & attaches streams
  // -------------------------------------------------------------------------
  const basePanelHandlers = {
    onAcceptIncoming: () => {},
    onRejectIncoming: () => {},
    onEndCall: () => {},
    onToggleCamera: () => {},
    onToggleMic: () => {},
    onUnlockAudio: async () => true,
    onExpandToFullscreen: () => {},
  };

  const incomingAudioHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'incoming',
      call: incomingAudioCall,
      callStatus: 'ringing',
      connectionState: 'new',
      callDuration: 0,
      localStream: null,
      remoteStream: null,
      cameraActive: false,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: true,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: false, ringtone: 'default' },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    incomingAudioHtml.includes('data-testid="in-chat-incoming-call"') &&
      incomingAudioHtml.includes('Incoming Audio Call') &&
      incomingAudioHtml.includes('Bob') &&
      incomingAudioHtml.includes('Accept') &&
      incomingAudioHtml.includes('Decline') &&
      incomingAudioHtml.includes('Tap to enable ringtone sound'),
    '10a. Incoming audio InChatCallPanel renders caller info, Accept, Decline, and ringtone unlock'
  );

  const incomingVideoHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'incoming',
      call: incomingVideoCall,
      callStatus: 'ringing',
      connectionState: 'new',
      callDuration: 0,
      localStream: null,
      remoteStream: null,
      cameraActive: false,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: false,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: false },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    incomingVideoHtml.includes('Incoming Video Call') &&
      incomingVideoHtml.includes('Accept') &&
      incomingVideoHtml.includes('Decline'),
    '10b. Incoming video InChatCallPanel renders Incoming Video Call with Accept and Decline'
  );

  const outgoingHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'active',
      call: outgoingAudioCall,
      callStatus: 'ringing',
      connectionState: 'new',
      callDuration: 0,
      localStream: {} as MediaStream,
      remoteStream: null,
      cameraActive: false,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: true,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: false, callerTune: 'default' },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    outgoingHtml.includes('Calling...') &&
      outgoingHtml.includes('Cancel Call') &&
      outgoingHtml.includes('Tap to enable caller tune'),
    '10c. Outgoing InChatCallPanel renders Calling status, Cancel Call, and caller tune unlock'
  );

  const activeAudioHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'active',
      call: makeCall({ mediaKind: 'audio', status: 'active' }),
      callStatus: 'active',
      connectionState: 'connected',
      callDuration: 75,
      localStream: {} as MediaStream,
      remoteStream: {} as MediaStream,
      cameraActive: false,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: false,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: false },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    activeAudioHtml.includes('Audio Call · 01:15') &&
      activeAudioHtml.includes('Mute') &&
      activeAudioHtml.includes('End Call') &&
      activeAudioHtml.includes('Minimize call view'),
    '10d. Active audio InChatCallPanel renders duration (01:15), Mute, End Call, and Minimize'
  );

  const activeVideoHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'active',
      call: makeCall({ mediaKind: 'video', status: 'active' }),
      callStatus: 'active',
      connectionState: 'connected',
      callDuration: 12,
      localStream: {} as MediaStream,
      remoteStream: {} as MediaStream,
      cameraActive: true,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: false,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: false },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    activeVideoHtml.includes('data-testid="in-chat-remote-video"') &&
      activeVideoHtml.includes('data-testid="in-chat-local-video"') &&
      activeVideoHtml.includes('Video Call · 00:12') &&
      activeVideoHtml.includes('Camera') &&
      activeVideoHtml.includes('Mute') &&
      !activeVideoHtml.includes('<audio'),
    '11. Active video InChatCallPanel binds local & remote video tags without duplicate <audio> elements'
  );

  assert(
    inChatPanelSrc.includes('remoteVideoRef.current.srcObject = remoteStream || null') &&
      inChatPanelSrc.includes('localVideoRef.current.srcObject = localStream || null') &&
      callContextSrc.includes('remoteAudioRef.current.srcObject = remoteStream || null'),
    '11b. Stream binding attaches local/remote video in panel and preserves single global remoteAudioRef'
  );

  // Verify PrivateChatPane wires existing CallContext handlers cleanly
  assert(
    paneSrc.includes('onAcceptIncoming={acceptIncomingCall}') &&
      paneSrc.includes('onRejectIncoming={rejectIncomingCall}') &&
      paneSrc.includes('onEndCall={endCurrentCall}') &&
      paneSrc.includes('onToggleCamera={toggleCamera}') &&
      paneSrc.includes('onToggleMic={toggleMic}'),
    '10e. PrivateChatPane delegates all actions directly to existing CallContext handlers'
  );

  // Verify FloatingChatManager shows minimized cue cleanly
  assert(
    floatingMgrSrc.includes('useOptionalCall') &&
      floatingMgrSrc.includes('Incoming call') &&
      floatingMgrSrc.includes('Call in progress'),
    '8b. FloatingChatManager shows restore cue on minimized chat tab during matching call'
  );

  // -------------------------------------------------------------------------
  // 12. Guest audio/video restrictions remain strictly enforced
  // -------------------------------------------------------------------------
  const guestVideoOutgoingGate = evaluateOutgoingCallGate({
    currentUser: { id: USER_ALICE, isGuest: true, audioCallEnabled: true, videoCallEnabled: false },
    hasActiveSession: true,
    mediaKind: 'video',
    partnerIsGuest: false,
    language: 'en',
  });
  const guestVideoAcceptGate = evaluateIncomingCallAcceptGate({
    currentUser: { id: USER_ALICE, isGuest: true, audioCallEnabled: true, videoCallEnabled: false },
    hasActiveSession: true,
    mediaKind: 'video',
    initiatorIsGuest: false,
    language: 'en',
  });
  const guestAudioOutgoingGate = evaluateOutgoingCallGate({
    currentUser: { id: USER_ALICE, isGuest: true, audioCallEnabled: true, videoCallEnabled: false },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: true,
    language: 'en',
  });
  const guestIncomingVideoHtml = renderToStaticMarkup(
    React.createElement(InChatCallPanel, {
      mode: 'incoming',
      call: incomingVideoCall,
      callStatus: 'ringing',
      connectionState: 'new',
      callDuration: 0,
      localStream: null,
      remoteStream: null,
      cameraActive: false,
      micActive: true,
      deviceError: null,
      audioAutoplayBlocked: false,
      isAcceptingIncoming: false,
      currentUser: { id: USER_ALICE, isGuest: true },
      language: 'en',
      ...basePanelHandlers,
    })
  );
  assert(
    guestVideoOutgoingGate.allowed === false &&
      guestVideoOutgoingGate.code === 'GUEST_VIDEO_CALL_FORBIDDEN' &&
      guestVideoAcceptGate.allowed === false &&
      guestVideoAcceptGate.code === 'GUEST_VIDEO_CALL_FORBIDDEN' &&
      guestAudioOutgoingGate.allowed === true &&
      guestIncomingVideoHtml.includes('Guest accounts cannot accept video calls') &&
      guestIncomingVideoHtml.includes('Register'),
    '12. Guest video restrictions & audio-only permissions remain enforced in gates and InChatCallPanel'
  );

  // -------------------------------------------------------------------------
  // 13. Existing full-screen fallback still works
  // -------------------------------------------------------------------------
  const ownershipFullscreenFallback = deriveCallPresentationOwnership({
    hosts: [hostAB],
    incomingCall: null,
    activeCall: makeCall({ mediaKind: 'video', status: 'active' }),
    callStatus: 'active',
    callPresentation: 'fullscreen',
    isCallModalOpen: true,
    currentUserId: USER_ALICE,
  });
  assert(
    ownershipFullscreenFallback.shouldRenderGlobalFullscreen === true &&
      !ownershipFullscreenFallback.shouldRenderGlobalMinimized &&
      callContextSrc.includes('dockCallToChat') &&
      callContextSrc.includes('expandCallToFullscreen'),
    '13. Fullscreen fallback renders when callPresentation is fullscreen and supports docking back to chat'
  );

  console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${total})`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
