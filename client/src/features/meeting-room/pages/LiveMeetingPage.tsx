import { API_URL } from '../../../lib/apiUrl';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { MonitorUp, X } from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import { consumeOwnSentMessage } from '../../collaboration/hooks/useChat';
import { getAccessToken } from '../../../services/auth/auth.service';
import { meetingsService, type Meeting } from '../../../services/meetings/meetings.service';
import { useLiveMeetingShell } from '../../dashboard/layouts/LiveMeetingShellContext';
import { useMeeting, type ToastOptions } from '../../meeting/hooks/useMeeting';
import { recoveryBannerCopy } from '../../meeting/lib/connection-recovery';
import {
  loadGuestDisplayName,
  saveGuestDisplayName,
  inviteTokenEmail,
} from '../../meeting/lib/guest-display-name';
import { setLiveMeetingPresence } from '../../meeting/lib/live-meeting-presence';
import { useLocalMedia } from '../../media/hooks/useLocalMedia';
import { useBackgroundEffect } from '../../media/hooks/useBackgroundEffect';
import { useActiveSpeakers } from '../../media/hooks/useActiveSpeakers';
import { useReactions } from '../../collaboration/hooks/useReactions';
import { ReactionOverlay } from '../../collaboration/components/ReactionOverlay/ReactionOverlay';
import { useMeetingScreenRecorder } from '../../media/recording/useMeetingScreenRecorder';
import { useWhiteboardVisibility } from '../../whiteboard/hooks/useWhiteboardVisibility';

// Excalidraw is large; load it only when someone opens the whiteboard.
const WhiteboardStage = lazy(() =>
  import('../../whiteboard/components/WhiteboardStage').then((m) => ({ default: m.WhiteboardStage })),
);
import {
  ControlRequestDialog,
  RemoteControlBanner,
  useRemoteControl,
} from '../../remote-control';
import type { CommandHandlerMap } from '../../remote-control/types';
import { cn } from '../../../lib/cn';
import { MeetingPreJoinScreen } from '../components/MeetingPreJoinScreen';
import { MeetingRejoinScreen } from '../components/MeetingRejoinScreen';
import { MeetingRoomHeader } from '../components/MeetingRoomHeader';
import { VideoTile, type LiveParticipant } from '../components/VideoTile';
import { ConferenceControlBar } from '../components/ConferenceControlBar';
import { MeetingDeviceSettings } from '../components/MeetingDeviceSettings';
import { BackgroundEffectPicker } from '../components/BackgroundEffectPicker';
import { MeetingVideoGrid } from '../components/MeetingVideoGrid';
import { ParticipantsPanel } from '../components/ParticipantsPanel';
import { MeetingChatPanel } from '../components/MeetingChatPanel';
import { useMeetingModeration, emitHostModerate } from '../hooks/useMeetingModeration';
import type { ParticipantModerationAction } from '../components/ParticipantRowMenu';
import { getMeetingAudioOutputId, setMeetingAudioOutput } from '../lib/audio-output';

/**
 * New Samtal live meeting experience (pre-join + in-call).
 * Leave exits only you. End (host) ends the live meeting for everyone.
 */
export function LiveMeetingPage() {
  const { roomId = 'meeting' } = useParams<{ roomId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user, activeWorkspace } = useAuth();
  const meetingShell = useLiveMeetingShell();
  // Guests join with the personal token from their invitation email; the
  // invited address comes from that token, never from a typed field.
  const inviteToken = searchParams.get('invite')?.trim() || null;
  const inviteEmail = inviteTokenEmail(inviteToken);
  const [displayName, setDisplayName] = useState(() => {
    if (user?.name) return user.name;
    if (roomId && inviteEmail) return loadGuestDisplayName(roomId, inviteEmail) ?? '';
    return '';
  });
  const [guestEmail, setGuestEmail] = useState(() => inviteEmail);
  const guestEmailLocked = Boolean(inviteToken);
  const [guestToken, setGuestToken] = useState<string | null>(null);
  const [guestUserId, setGuestUserId] = useState<string | null>(null);
  const [nameRemembered, setNameRemembered] = useState(() => {
    if (user?.name) return true;
    return Boolean(roomId && inviteEmail && loadGuestDisplayName(roomId, inviteEmail));
  });
  const autoJoinAttemptedRef = useRef(false);
  const [waitingList, setWaitingList] = useState<
    { requestId: string; name: string; avatarUrl?: string | null; avatarColor?: string | null; isGuest?: boolean }[]
  >([]);

  const [meetingMeta, setMeetingMeta] = useState<Meeting | null>(null);
  const [joinGate, setJoinGate] = useState<{
    joinable: boolean;
    title: string;
    message: string | null;
    code: string | null;
    status: string;
  } | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  // Start collapsed — xl side rail stays visible; panels expand on demand.
  const [showParticipants, setShowParticipants] = useState(false);
  const [showChat, setShowChat] = useState(false);
  /** Chat messages from others that arrived while the chat panel was closed. */
  const [unreadChat, setUnreadChat] = useState(0);
  const showChatRef = useRef(showChat);
  showChatRef.current = showChat;
  const [whiteboardOpen, setWhiteboardOpen] = useState(false);
  const [chatDisabled, setChatDisabled] = useState(false);
  const [pendingRemoteShare, setPendingRemoteShare] = useState(false);
  const [toasts, setToasts] = useState<
    { id: string; message: string; key?: string; tone?: 'recording' }[]
  >([]);
  const [leavePromptOpen, setLeavePromptOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmailDraft, setInviteEmailDraft] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [recordingTick, setRecordingTick] = useState(Date.now());
  const [meetingEnded, setMeetingEnded] = useState(false);
  const [deviceSettingsOpen, setDeviceSettingsOpen] = useState(false);
  const [meetingLocked, setMeetingLocked] = useState(false);
  /** Host kicked this participant — show a clear screen before leaving. */
  const [removedByHost, setRemovedByHost] = useState<{ message: string } | null>(null);
  const [audioInputId, setAudioInputId] = useState('');
  const [audioOutputId, setAudioOutputId] = useState(() => getMeetingAudioOutputId());
  const [videoInputId, setVideoInputId] = useState('');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const publishedTrackIdsRef = useRef<Set<string>>(new Set());
  /** One auto-start attempt per join; host stop/restart does not change workspace settings. */
  const autoRecordStartedRef = useRef(false);
  /** When true, navigation/leave is intentional (Leave / End / host ended). */
  const allowLeaveRef = useRef(false);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const addToast = useCallback((message: string, opts?: ToastOptions) => {
    const id = crypto.randomUUID();
    const key = opts?.key;
    setToasts((prev) => [
      // A keyed toast replaces the earlier one with the same key (e.g. the recording notice).
      ...(key ? prev.filter((t) => t.key !== key) : prev),
      { id, message, key, tone: opts?.tone },
    ]);
    if (!opts?.sticky) {
      window.setTimeout(
        () => setToasts((prev) => prev.filter((t) => t.id !== id)),
        opts?.durationMs ?? 3500,
      );
    }
  }, []);

  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;
    const emailForLookup = guestEmail.trim().toLowerCase() || null;
    meetingsService
      .getJoinStatus(roomId, { email: emailForLookup })
      .then((s) => {
        if (cancelled) return;
        setJoinGate({
          joinable: s.joinable,
          title: s.title,
          message: s.message,
          code: s.code,
          status: s.status,
        });
        if (!user && s.previousDisplayName) {
          setDisplayName((prev) => prev.trim() || s.previousDisplayName!);
          setNameRemembered(true);
          if (emailForLookup) {
            saveGuestDisplayName(roomId, emailForLookup, s.previousDisplayName);
          }
        } else if (!user && s.previouslyAdmitted && emailForLookup) {
          const local = loadGuestDisplayName(roomId, emailForLookup);
          if (local) {
            setDisplayName((prev) => prev.trim() || local);
            setNameRemembered(true);
          }
        }
      })
      .catch(() => {
        if (!cancelled) setJoinGate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [roomId, guestEmail, user]);

  useEffect(() => {
    if (!activeWorkspace?.workspaceId || !roomId) return;
    meetingsService
      .getByRoomId(activeWorkspace.workspaceId, roomId)
      .then((m) => {
        setMeetingMeta(m);
        if (m.status === 'cancelled') {
          navigate(`/app/meetings/${m.id}`, { replace: true });
          return;
        }
        // Upcoming until scheduled date/time — do not allow early join
        if (
          m.status === 'scheduled' &&
          m.scheduledAt &&
          new Date(m.scheduledAt).getTime() > Date.now()
        ) {
          navigate(`/app/meetings/${m.id}`, { replace: true });
          return;
        }
        if (m.status === 'ended') {
          setJoinGate({
            joinable: false,
            title: m.title || 'Meeting',
            message: 'This meeting has ended.',
            code: 'MEETING_ENDED',
            status: 'ended',
          });
        }
      })
      .catch(() => setMeetingMeta(null));
  }, [activeWorkspace?.workspaceId, roomId, navigate]);

  useEffect(() => {
    if (user?.name) setDisplayName(user.name);
  }, [user?.name]);

  const accessToken = guestToken || getAccessToken() || '';
  const effectiveUserId = guestUserId || user?.id;
  const effectiveName = displayName.trim() || user?.name || 'Guest';

  const {
    joined,
    waiting,
    waitingForHost,
    muteOnEntry,
    participantId,
    joinMeeting,
    leaveMeeting,
    rejoinMeeting,
    connectionState,
    recoveryOutcome,
    rejoinBusy,
    needsRejoinScreen,
    mediaEpoch,
    session,
    peers,
    remoteStreams,
    socket,
    creatorId,
    isRecording: roomRecording,
    recordingStartedAt: roomRecordingStartedAt,
  } = useMeeting(roomId, accessToken, effectiveName, effectiveUserId, addToast);

  const isHost = Boolean(effectiveUserId && creatorId && effectiveUserId === creatorId);
  const isHostViewer = isHost;

  const { announceOpen, announceClose, isOpener } = useWhiteboardVisibility({
    socket,
    roomId,
    joined,
    localParticipantId: participantId,
    setWhiteboardOpen,
    addToast,
  });

  const {
    localStream,
    screenStream,
    startLocalMedia,
    startScreenShare,
    stopScreenShare,
    replaceVideoTrack,
    replaceAudioTrack,
    error: mediaError,
  } = useLocalMedia();
  // AI virtual background / blur. `cameraStream` is what we preview and send;
  // `localStream` stays the raw capture (device switching, mute toggles, leave).
  const background = useBackgroundEffect(localStream, { paused: isCameraOff });
  const cameraStream = background.outputStream ?? localStream;
  const getOutgoingVideoTrack = background.getOutgoingVideoTrack;
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);
  // Dashboard "Share Screen" quick action → offer one-tap sharing after join.
  // (getDisplayMedia needs a user gesture, so it can't start automatically.)
  const [sharePromptOpen, setSharePromptOpen] = useState(() => searchParams.get('share') === '1');
  const { activeReactions, sendReaction, raisedHands, toggleRaiseHand, setRaiseHand } = useReactions(
    roomId,
    participantId || '__pre_join__',
  );

  const getAudioStreams = useCallback((): MediaStream[] => {
    const streams: MediaStream[] = [];
    if (localStream) streams.push(localStream);
    if (screenStream) streams.push(screenStream);
    peers.forEach((p) => {
      const remote = remoteStreams.get(p.id);
      if (remote?.audio) streams.push(remote.audio);
      else if (remote?.camera) streams.push(remote.camera);
      if (remote?.screen) streams.push(remote.screen);
    });
    return streams;
  }, [localStream, screenStream, peers, remoteStreams]);

  const {
    isRecording,
    isBusy: isRecordingBusy,
    recordingStartedAt,
    startRecording,
    stopRecording,
    unsavedRecording,
    recordingSaveError,
    retryFailedUpload,
    downloadFailedRecording,
  } = useMeetingScreenRecorder({
    roomId,
    workspaceId: activeWorkspace?.workspaceId ?? (meetingMeta as { workspaceId?: string } | null)?.workspaceId ?? null,
    getStageEl: () => stageRef.current,
    getAudioStreams,
    addToast,
  });

  // Workspace autoRecord (copied onto the meeting at create) → start once when host joins.
  // Host can stop / start again manually; that only affects this call, not workspace settings.
  useEffect(() => {
    if (!joined) {
      autoRecordStartedRef.current = false;
      return;
    }
    if (!isHost) return;
    if (meetingMeta?.settings?.autoRecord !== true) return;
    if (autoRecordStartedRef.current || isRecording || isRecordingBusy) return;

    let attempts = 0;
    const tryStart = () => {
      if (autoRecordStartedRef.current || isRecording || isRecordingBusy) return;
      if (!stageRef.current) {
        if (attempts++ < 10) {
          window.setTimeout(tryStart, 500);
        }
        return;
      }
      autoRecordStartedRef.current = true;
      void startRecording();
    };

    const timer = window.setTimeout(tryStart, 1_500);
    return () => window.clearTimeout(timer);
  }, [
    joined,
    isHost,
    meetingMeta?.settings?.autoRecord,
    isRecording,
    isRecordingBusy,
    startRecording,
  ]);

  // Browser tab close / refresh / back without using Leave
  useEffect(() => {
    if (!joined) return;

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (allowLeaveRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };

    window.history.pushState({ liveMeetingGuard: true }, '');
    const onPopState = () => {
      if (allowLeaveRef.current) return;
      setLeavePromptOpen(true);
      window.history.pushState({ liveMeetingGuard: true }, '');
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('popstate', onPopState);
    };
  }, [joined]);

  useEffect(() => {
    void startLocalMedia().catch(() => {});
  }, [startLocalMedia]);

  // Pause shell HTTP polls (/mine, meetings list) for the duration of this call.
  useEffect(() => {
    const active = joined || waiting || waitingForHost;
    setLiveMeetingPresence(active);
    return () => setLiveMeetingPresence(false);
  }, [joined, waiting, waitingForHost]);

  useEffect(() => {
    if (!socket) return;
    const onEnded = (payload?: { reason?: string }) => {
      addToast(
        payload?.reason === 'duration'
          ? 'This meeting has ended. The scheduled time has passed.'
          : 'Host ended the meeting',
      );
      allowLeaveRef.current = true;
      setMeetingEnded(true);
      void (async () => {
        // Stop recording first so the blob is uploaded before we navigate away.
        let saveResult: Awaited<ReturnType<typeof stopRecording>> = 'idle';
        if (isRecording) {
          try { saveResult = await stopRecording(); } catch { /* recording status is reported by the hook */ }
        }
        localStream?.getTracks().forEach((t) => t.stop());
        screenStream?.getTracks().forEach((t) => t.stop());
        await leaveMeeting();
        if (saveResult === 'upload-failed' || unsavedRecording) return;
        navigate('/app/meetings');
      })();
    };
    socket.on('meeting-ended', onEnded);
    return () => {
      socket.off('meeting-ended', onEnded);
    };
  }, [socket, leaveMeeting, navigate, addToast, localStream, screenStream, isRecording, stopRecording, unsavedRecording]);

  const handleJoin = async (): Promise<boolean> => {
    setJoinError(null);
    if (!displayName.trim()) {
      setJoinError('Please enter your name to join.');
      return false;
    }
    setIsJoining(true);
    try {
      let token = getAccessToken();
      if (!token) {
        if (!inviteToken) {
          throw new Error(
            'Guests join with the personal link from their invitation email. Open that link, or sign in.',
          );
        }
        const email = inviteEmail;
        const res = await fetch(`${API_URL}/auth/guest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ name: displayName.trim(), roomId, inviteToken }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not join as guest');
        token = data.tokens?.accessToken as string;
        setGuestToken(token);
        setGuestUserId(data.user?.id ?? null);
        if (email) saveGuestDisplayName(roomId, email, displayName.trim());
        setNameRemembered(true);
      }

      const stream = localStream ?? (await startLocalMedia());
      if (!stream || stream.getTracks().length === 0) {
        throw mediaError ?? new Error(
          'Could not access camera or microphone. Click Allow camera and microphone, then choose Allow in the browser prompt.',
        );
      }
      await joinMeeting(token);
      return true;
    } catch (err: unknown) {
      setJoinError(err instanceof Error ? err.message : 'Failed to join. Is the backend running?');
      return false;
    } finally {
      setIsJoining(false);
    }
  };

  // Returning invite guests: skip the name prompt and enter the meeting automatically.
  useEffect(() => {
    if (joined || waiting || waitingForHost || isJoining) return;
    if (!nameRemembered || !displayName.trim()) return;
    if (user || !guestEmailLocked) return;
    if (joinGate && !joinGate.joinable) return;
    if (!localStream) return;
    if (autoJoinAttemptedRef.current) return;
    autoJoinAttemptedRef.current = true;
    void handleJoin().then((ok) => {
      if (!ok) autoJoinAttemptedRef.current = false;
    });
    // handleJoin closes over latest state; run once when media + remembered name are ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    joined,
    waiting,
    waitingForHost,
    isJoining,
    nameRemembered,
    displayName,
    user,
    guestEmailLocked,
    joinGate,
    localStream,
  ]);

  // Meeting / workspace mute-on-entry → mute local mic as soon as join confirms it.
  useEffect(() => {
    if (muteOnEntry || meetingMeta?.settings?.muteOnEntry) {
      setIsMuted(true);
    }
  }, [muteOnEntry, meetingMeta?.settings?.muteOnEntry, mediaEpoch]);

  // After admitted / host join / media recovery — publish local media (once per track id per epoch)
  useEffect(() => {
    if (!joined) {
      publishedTrackIdsRef.current.clear();
      return;
    }
    // New MediaSession after reconnect — allow republish of the same track ids.
    publishedTrackIdsRef.current.clear();
    const sess = session.current;
    let stream = localStream;
    if (!sess) return;
    const startMuted =
      isMuted || muteOnEntry || Boolean(meetingMeta?.settings?.muteOnEntry);

    void (async () => {
      try {
        // Network handovers often end getUserMedia tracks — refresh before produce.
        const liveCount = stream?.getTracks().filter((t) => t.readyState === 'live').length ?? 0;
        if (!stream || liveCount === 0) {
          stream = await startLocalMedia();
          if (!stream || stream.getTracks().filter((t) => t.readyState === 'live').length === 0) {
            throw new Error('No live media tracks');
          }
        }
        for (const track of stream.getAudioTracks()) {
          if (track.readyState !== 'live') continue;
          if (publishedTrackIdsRef.current.has(track.id)) continue;
          publishedTrackIdsRef.current.add(track.id);
          try {
            const producer = await sess.produce(track, 'microphone');
            // Preserve user mute preference / mute-on-entry across recovery.
            if (startMuted && producer) {
              await sess.pauseProducer(producer.id);
              setIsMuted(true);
            }
          } catch (err) {
            publishedTrackIdsRef.current.delete(track.id);
            throw err;
          }
        }
        for (const track of stream.getVideoTracks()) {
          if (track.readyState !== 'live') continue;
          if (publishedTrackIdsRef.current.has(track.id)) continue;
          publishedTrackIdsRef.current.add(track.id);
          // Send the virtual-background track when an effect is on. Its track is
          // stable across camera switches, so skip if it's already being sent.
          const outgoing = background.getOutgoingVideoTrack(track);
          if (
            sess
              .getProducersBySource('camera')
              .some((p) => !p.closed && p.track === outgoing)
          ) {
            continue;
          }
          try {
            const producer = await sess.produce(outgoing, 'camera', true);
            if (isCameraOff && producer) {
              await sess.pauseProducer(producer.id);
            }
            // Effect toggled while produce() was in flight → send the latest track.
            const latest = background.getOutgoingVideoTrack(track);
            if (producer && latest !== outgoing && latest.readyState === 'live') {
              await producer.replaceTrack({ track: latest });
            }
          } catch (err) {
            publishedTrackIdsRef.current.delete(track.id);
            throw err;
          }
        }
      } catch {
        addToast('Could not publish camera/microphone');
      }
    })();
    // mediaEpoch intentionally included so soft reconnect republishes on a new session.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isMuted/isCameraOff applied at publish time only
  }, [
    joined,
    localStream,
    session,
    addToast,
    mediaEpoch,
    startLocalMedia,
    muteOnEntry,
    meetingMeta?.settings?.muteOnEntry,
  ]);

  // Background effect toggled on/off mid-call → swap the camera producer's
  // track in place (no renegotiation, remote peers keep their consumer).
  const outgoingVideoTrack = background.outgoingVideoTrack;
  useEffect(() => {
    if (!joined || !outgoingVideoTrack || outgoingVideoTrack.readyState !== 'live') return;
    const sess = session.current;
    if (!sess) return;
    const producers = sess.getProducersBySource('camera').filter((p) => !p.closed);
    if (producers.length === 0 || producers.every((p) => p.track === outgoingVideoTrack)) return;
    sess.replaceProducerTrack('camera', outgoingVideoTrack).catch(() => {
      addToast('Could not apply background effect to your camera');
    });
  }, [joined, outgoingVideoTrack, session, mediaEpoch, addToast]);

  useEffect(() => {
    setMeetingLocked(Boolean(meetingMeta?.settings?.locked));
  }, [meetingMeta?.settings?.locked]);

  useEffect(() => {
    if (!localStream) return;
    const mic = localStream.getAudioTracks()[0]?.getSettings()?.deviceId;
    const cam = localStream.getVideoTracks()[0]?.getSettings()?.deviceId;
    if (mic) setAudioInputId(mic);
    if (cam) setVideoInputId(cam);
  }, [localStream]);

  // Host waiting-room requests
  useEffect(() => {
    if (!socket || !joined || !isHost) return;
    const onRequest = (payload: {
      requestId: string;
      name: string;
      avatarUrl?: string | null;
      avatarColor?: string | null;
      isGuest?: boolean;
    }) => {
      setWaitingList((prev) =>
        prev.some((w) => w.requestId === payload.requestId) ? prev : [...prev, payload],
      );
      setShowParticipants(true);
      addToast(`${payload.name} is waiting to join`);
    };
    const onResolved = (payload: { requestId: string }) => {
      setWaitingList((prev) => prev.filter((w) => w.requestId !== payload.requestId));
    };
    socket.on('waiting-join-request', onRequest);
    socket.on('waiting-request-resolved', onResolved);
    socket.emit('list-waiting', { roomId }, (res: { waiting?: typeof waitingList } | undefined) => {
      if (res?.waiting) setWaitingList(res.waiting);
    });
    return () => {
      socket.off('waiting-join-request', onRequest);
      socket.off('waiting-request-resolved', onResolved);
    };
  }, [socket, joined, isHost, roomId, addToast]);

  useEffect(() => {
    if (!socket || !joined) return;
    const onLock = (payload: { roomId?: string; locked?: boolean }) => {
      if (payload.roomId && payload.roomId !== roomId) return;
      setMeetingLocked(Boolean(payload.locked));
      addToast(payload.locked ? 'Meeting locked' : 'Meeting unlocked');
    };
    socket.on('meeting-lock-changed', onLock);
    return () => {
      socket.off('meeting-lock-changed', onLock);
    };
  }, [socket, joined, roomId, addToast]);

  const handleSelectMic = useCallback(
    async (deviceId: string) => {
      const track = await replaceAudioTrack(deviceId);
      if (!track) {
        addToast('Could not switch microphone');
        return;
      }
      setAudioInputId(deviceId);
      try {
        await session.current?.replaceProducerTrack('microphone', track);
      } catch {
        addToast('Microphone switched locally; republish may be needed');
      }
    },
    [replaceAudioTrack, session, addToast],
  );

  const handleSelectCamera = useCallback(
    async (deviceId: string) => {
      const track = await replaceVideoTrack(deviceId);
      if (!track) {
        addToast('Could not switch camera');
        return;
      }
      setVideoInputId(deviceId);
      try {
        // With a background effect on, the processor's output track is kept and
        // only its input changes — replacing with the same track is a no-op.
        await session.current?.replaceProducerTrack('camera', getOutgoingVideoTrack(track));
      } catch {
        addToast('Camera switched locally; republish may be needed');
      }
    },
    [replaceVideoTrack, session, addToast, getOutgoingVideoTrack],
  );

  const handleSelectSpeaker = useCallback(
    async (deviceId: string) => {
      setAudioOutputId(deviceId);
      try {
        await setMeetingAudioOutput(deviceId);
      } catch {
        addToast('Could not switch speaker');
      }
    },
    [addToast],
  );

  const handleToggleLock = useCallback(() => {
    if (!socket || !isHost) return;
    const next = !meetingLocked;
    socket.emit(next ? 'lock-meeting' : 'unlock-meeting', { roomId }, (res: { error?: string; locked?: boolean } | undefined) => {
      if (res?.error) {
        addToast(res.error);
        return;
      }
      if (typeof res?.locked === 'boolean') setMeetingLocked(res.locked);
    });
  }, [socket, isHost, meetingLocked, roomId, addToast]);

  const handleAdmitWaiting = (requestId: string) => {
    socket?.emit('admit-waiting', { roomId, requestId }, (res: { error?: string } | undefined) => {
      if (res?.error) addToast(res.error);
    });
  };
  const handleDenyWaiting = (requestId: string) => {
    socket?.emit('deny-waiting', { roomId, requestId }, (res: { error?: string } | undefined) => {
      if (res?.error) addToast(res.error);
    });
  };

  const handleToggleMute = async () => {
    const sess = session.current;
    if (!sess) return;
    for (const p of sess.getProducersBySource('microphone')) {
      if (isMuted) await sess.resumeProducer(p.id);
      else await sess.pauseProducer(p.id);
    }
    setIsMuted((m) => !m);
  };

  const handleToggleCamera = async () => {
    const sess = session.current;
    if (!sess) return;
    for (const p of sess.getProducersBySource('camera')) {
      if (isCameraOff) await sess.resumeProducer(p.id);
      else await sess.pauseProducer(p.id);
    }
    setIsCameraOff((c) => !c);
  };

  const handleShareScreen = async () => {
    // Phone browsers (iOS Safari, Android Chrome) don't implement screen capture,
    // so getDisplayMedia is missing — explain instead of failing silently.
    if (!screenStream && typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
      addToast(
        "Screen sharing isn't supported in this browser. Join from a computer (Chrome, Edge, Firefox or Safari) to share your screen.",
      );
      return;
    }
    try {
      const sess = session.current;
      if (!sess) {
        addToast('Still connecting — try again in a moment');
        return;
      }
      if (screenStream) {
        stopScreenShare();
        for (const p of sess.getProducersBySource('screen')) await sess.closeProducer(p.id);
        return;
      }
      if (someoneElseSharing) {
        addToast('Someone else is already sharing their screen');
        return;
      }
      for (const p of sess.getProducersBySource('screen')) await sess.closeProducer(p.id);
      const stream = await startScreenShare();
      if (!stream) {
        addToast('Screen sharing was cancelled or blocked by the browser');
        return;
      }
      for (const track of stream.getVideoTracks()) {
        const producer = await sess.produce(track, 'screen');
        track.addEventListener('ended', () => {
          void sess.closeProducer(producer.id);
          stopScreenShare();
        });
      }
      addToast('You are sharing your screen');
    } catch {
      addToast('Screen share failed');
    }
  };

  const handleStopScreenShare = async () => {
    stopScreenShare();
    const sess = session.current;
    if (!sess) return;
    for (const p of sess.getProducersBySource('screen')) await sess.closeProducer(p.id);
  };

  const handleToggleWhiteboard = () => {
    if (whiteboardOpen) {
      if (isOpener()) announceClose();
      else addToast('Only the person who opened the whiteboard can close it for everyone');
      return;
    }
    announceOpen();
  };

  /** Leave only yourself — does not end the live meeting. */
  const handleLeave = async (destination?: string) => {
    allowLeaveRef.current = true;
    if (isRecording) {
      try {
        const result = await stopRecording();
        if (result === 'upload-failed') {
          allowLeaveRef.current = false;
          return;
        }
      } catch {
        /* ignore */
      }
    }
    if (unsavedRecording) {
      allowLeaveRef.current = false;
      addToast('Retry saving the recording or download a copy before leaving.');
      return;
    }
    localStream?.getTracks().forEach((t) => t.stop());
    screenStream?.getTracks().forEach((t) => t.stop());
    await leaveMeeting();
    navigate(destination ?? (user ? '/app/meetings' : '/'));
  };

  const recoverFailedRecording = async (action: 'retry' | 'download') => {
    if (action === 'retry') {
      const saved = await retryFailedUpload();
      if (saved && meetingEnded) navigate('/app/meetings');
      return;
    }
    downloadFailedRecording();
    if (meetingEnded) navigate('/app/meetings');
  };

  /** Host ends live for everyone. */
  const handleEndMeeting = async () => {
    if (!isHost) {
      addToast('Only the host can end the meeting for everyone');
      return;
    }
    socket?.emit('end-meeting', { roomId }, (res: { error?: string } | undefined) => {
      if (res?.error) addToast(res.error);
    });
    if (meetingMeta?.id && activeWorkspace?.workspaceId) {
      try {
        await meetingsService.end(activeWorkspace.workspaceId, meetingMeta.id);
      } catch {
        // socket path is primary
      }
    }
    await handleLeave();
  };

  const confirmBlockedLeave = async () => {
    setLeavePromptOpen(false);
    await handleLeave();
  };

  const cancelBlockedLeave = () => {
    setLeavePromptOpen(false);
  };

  // Sidebar / shell asked to leave the live call before navigating away.
  useEffect(() => {
    if (!joined) return;
    const onRequestLeave = (event: Event) => {
      const to = (event as CustomEvent<{ to?: string }>).detail?.to;
      void handleLeave(to);
    };
    window.addEventListener('samtal:request-leave-meeting', onRequestLeave);
    return () => window.removeEventListener('samtal:request-leave-meeting', onRequestLeave);
    // handleLeave identity changes often; listen while joined.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined, user]);

  const remoteHandlers: CommandHandlerMap = useMemo(
    () => ({
      OPEN_CHAT: () => {
        setShowChat(true);
        setShowParticipants(false);
      },
      CLOSE_CHAT: () => setShowChat(false),
      OPEN_PARTICIPANTS: () => {
        setShowParticipants(true);
        setShowChat(false);
      },
      CLOSE_PARTICIPANTS: () => setShowParticipants(false),
      TOGGLE_CHAT_PANEL: () => {
        setShowChat((v) => !v);
        setShowParticipants(false);
      },
      TOGGLE_PARTICIPANTS_PANEL: () => {
        setShowParticipants((v) => !v);
        setShowChat(false);
      },
      TOGGLE_MUTE: () => {
        void handleToggleMute();
      },
      TOGGLE_CAMERA: () => {
        void handleToggleCamera();
      },
      START_SCREEN_SHARE: () => {
        if (!screenStream) setPendingRemoteShare(true);
      },
      STOP_SCREEN_SHARE: () => {
        setPendingRemoteShare(false);
        void handleStopScreenShare();
      },
      RAISE_HAND: () => setRaiseHand(true),
      LOWER_HAND: () => setRaiseHand(false),
      SEND_CHAT: (payload) => {
        const text = typeof payload.content === 'string' ? payload.content.trim() : '';
        if (!text || chatDisabled) return;
        socket?.emit('send-message', { roomId, content: text });
      },
      SEND_REACTION: (payload) => {
        if (typeof payload.reaction === 'string') sendReaction(payload.reaction);
      },
    }),
    [
      handleToggleMute,
      handleToggleCamera,
      handleStopScreenShare,
      screenStream,
      chatDisabled,
      socket,
      roomId,
      sendReaction,
      setRaiseHand,
    ],
  );

  const remoteControl = useRemoteControl({
    socket,
    roomId,
    localParticipantId: participantId,
    handlers: remoteHandlers,
    addToast,
  });

  useMeetingModeration(socket, {
    onMute: async () => {
      const sess = session.current;
      if (!sess) return;
      for (const p of sess.getProducersBySource('microphone')) await sess.pauseProducer(p.id);
      setIsMuted(true);
    },
    onUnmute: async () => {
      const sess = session.current;
      if (!sess) return;
      for (const p of sess.getProducersBySource('microphone')) await sess.resumeProducer(p.id);
      setIsMuted(false);
    },
    onCameraOff: async () => {
      const sess = session.current;
      if (!sess) return;
      for (const p of sess.getProducersBySource('camera')) await sess.pauseProducer(p.id);
      setIsCameraOff(true);
    },
    onCameraOn: async () => {
      const sess = session.current;
      if (!sess) return;
      for (const p of sess.getProducersBySource('camera')) await sess.resumeProducer(p.id);
      setIsCameraOff(false);
    },
    onDisableChat: () => setChatDisabled(true),
    onEnableChat: () => setChatDisabled(false),
    onKick: () => {
      const message = 'The host removed you from this meeting.';
      addToast(message);
      setRemovedByHost({ message });
      allowLeaveRef.current = true;
      void (async () => {
        try {
          localStream?.getTracks().forEach((t) => t.stop());
          screenStream?.getTracks().forEach((t) => t.stop());
          await leaveMeeting();
        } catch {
          /* still show removed screen */
        }
      })();
    },
    addToast,
  });

  const handleParticipantAction = useCallback(
    async (targetId: string, action: ParticipantModerationAction) => {
      if (action === 'request-control') {
        void remoteControl.requestControl(targetId);
        return;
      }
      if (!isHostViewer) {
        addToast('Only the host can moderate participants');
        return;
      }
      try {
        await emitHostModerate(socket, roomId, targetId, action);
      } catch (err) {
        addToast(err instanceof Error ? err.message : 'Action failed');
      }
    },
    [remoteControl, isHostViewer, socket, roomId, addToast],
  );

  // Speaking ring: measured from each person's audio (mic for you, received
  // audio for everyone else). Muted tracks are silent, so they never light up.
  const speakerSources = useMemo(
    () => [
      { id: participantId || 'local', stream: localStream },
      ...peers.map((p) => ({
        id: p.id,
        stream: p.isReconnecting ? null : remoteStreams.get(p.id)?.audio ?? null,
      })),
    ],
    [participantId, localStream, peers, remoteStreams],
  );
  const speakingIds = useActiveSpeakers(speakerSources);

  const tiles: LiveParticipant[] = useMemo(() => {
    const local: LiveParticipant = {
      id: participantId || 'local',
      name: effectiveName || 'You',
      stream: screenStream || cameraStream,
      isYou: true,
      isMuted,
      isCameraOff: screenStream ? false : isCameraOff,
      isHandRaised: raisedHands.has(participantId),
      isSpeaking: !isMuted && speakingIds.has(participantId || 'local'),
      avatarUrl: user?.avatarUrl ?? null,
      avatarColor: user?.avatarColor ?? null,
      isScreenShare: !!screenStream,
    };
    const remotes: LiveParticipant[] = peers.map((p) => {
      const remote = remoteStreams.get(p.id);
      const showingScreen = Boolean(remote?.screen?.getVideoTracks().some((t) => t.readyState !== 'ended'));
      const cameraHasVideo = Boolean(
        remote?.camera?.getVideoTracks().some((t) => t.readyState !== 'ended'),
      );
      // Only hide when the peer explicitly paused camera. Missing tracks mean
      // "still loading / no RTP yet", not camera-off.
      const resolvedCameraOff = showingScreen
        ? false
        : p.isCameraOff === true;
      return {
        id: p.id,
        name: p.name,
        stream: p.isReconnecting
          ? null
          : showingScreen
            ? remote!.screen
            : cameraHasVideo
              ? remote!.camera
              : null,
        audioStream: p.isReconnecting ? null : remote?.audio || null,
        isMuted: p.isReconnecting ? true : p.isMuted === true,
        isCameraOff: p.isReconnecting ? true : resolvedCameraOff,
        isHandRaised: raisedHands.has(p.id),
        isSpeaking: !p.isReconnecting && p.isMuted !== true && speakingIds.has(p.id),
        isReconnecting: Boolean(p.isReconnecting),
        avatarUrl: p.avatarUrl,
        avatarColor: p.avatarColor,
        isScreenShare: showingScreen && !p.isReconnecting,
      };
    });
    return [local, ...remotes];
  }, [participantId, effectiveName, user?.avatarUrl, user?.avatarColor, cameraStream, screenStream, isMuted, isCameraOff, peers, remoteStreams, raisedHands, speakingIds]);

  const panelPeople = useMemo(
    () =>
      tiles.map((t) => {
        const peer = peers.find((p) => p.id === t.id);
        const host =
          (t.isYou && isHost) ||
          (!!peer?.userId && !!creatorId && peer.userId === creatorId) ||
          peer?.isHost;
        const reconnecting = Boolean(peer?.isReconnecting);
        return {
          id: t.id,
          name: t.name,
          role: reconnecting
            ? 'Connection paused'
            : host
              ? 'Host'
              : t.isYou
                ? 'You'
                : 'Participant',
          muted: t.isMuted,
          isYou: t.isYou,
          avatarUrl: t.avatarUrl,
          avatarColor: t.avatarColor,
        };
      }),
    [tiles, peers, isHost, creatorId],
  );

  // Elapsed REC time: the host uses its own recorder clock; everyone else
  // uses the start time relayed by the server.
  const effectiveRecordingStartedAt = isRecording
    ? recordingStartedAt
    : roomRecording
      ? roomRecordingStartedAt
      : null;
  const showRecordingBadge = isRecording || roomRecording;

  // The "being recorded" notice is sticky; drop it whenever the room stops recording
  // (covers a stop event missed during a reconnect).
  useEffect(() => {
    if (showRecordingBadge) return;
    setToasts((prev) =>
      prev.some((t) => t.tone === 'recording') ? prev.filter((t) => t.tone !== 'recording') : prev,
    );
  }, [showRecordingBadge]);

  useEffect(() => {
    if (!effectiveRecordingStartedAt) return;
    setRecordingTick(Date.now());
    const id = window.setInterval(() => setRecordingTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [effectiveRecordingStartedAt]);

  // Tell the room when the host's browser recorder starts/stops so every
  // participant is notified. Re-sent after a rejoin; the server ignores repeats.
  const reportedRecordingRef = useRef<{ socket: unknown; recording: boolean } | null>(null);
  useEffect(() => {
    if (!socket || !joined || !isHost) return;
    const last = reportedRecordingRef.current;
    const sameSocket = last?.socket === socket;
    // Only report a real start/stop from this tab. A fresh (re)join that
    // isn't recording says nothing, so it can't clear another tab's recording.
    if (sameSocket ? last.recording === isRecording : !isRecording) {
      reportedRecordingRef.current = { socket, recording: isRecording };
      return;
    }
    reportedRecordingRef.current = { socket, recording: isRecording };
    // Tell the host if participants could not be notified (e.g. the API is
    // still running an older build without this event).
    let answered = false;
    const timer = window.setTimeout(() => {
      if (!answered) {
        console.warn('[Recording] server did not acknowledge meeting-recording-state');
        addToast('Participants could not be notified about the recording (server did not respond).');
      }
    }, 6000);
    socket.emit(
      'meeting-recording-state',
      { roomId, recording: isRecording },
      (res?: { success?: boolean; error?: string }) => {
        answered = true;
        window.clearTimeout(timer);
        if (res?.error) {
          console.warn('[Recording] notify failed', res.error);
          addToast(`Participants could not be notified: ${res.error}`);
        }
      },
    );
  }, [socket, joined, isHost, roomId, isRecording, addToast]);

  // Unread badge on the Chat control while the panel is closed.
  const participantIdRef = useRef(participantId);
  participantIdRef.current = participantId;
  useEffect(() => {
    if (!socket) return;
    const onChatMessage = (msg: {
      roomId?: string;
      content?: string;
      senderParticipantId?: string;
    }) => {
      // Always consume our own echo, even with the panel open, so it can't
      // be miscounted later.
      const mine =
        consumeOwnSentMessage(roomId, String(msg?.content ?? '').trim()) ||
        Boolean(
          msg?.senderParticipantId && msg.senderParticipantId === participantIdRef.current,
        );
      if (mine || showChatRef.current) return;
      setUnreadChat((n) => n + 1);
    };
    socket.on('chat-message', onChatMessage);
    return () => {
      socket.off('chat-message', onChatMessage);
    };
  }, [socket, roomId]);

  useEffect(() => {
    if (showChat) setUnreadChat(0);
  }, [showChat]);

  // Controlled peer publishes UI state so the controller mirrors mute/camera/hand/share.
  useEffect(() => {
    if (remoteControl.session?.role !== 'controlled') return;
    remoteControl.publishUiState({
      version: Date.now(),
      sidebar: showChat ? 'chat' : showParticipants ? 'participants' : null,
      layout: screenStream ? 'presentation' : 'gallery',
      selectedParticipantId: null,
      isMuted,
      isCameraOff,
      isSharingScreen: Boolean(screenStream),
      isHandRaised: raisedHands.has(participantId),
      chatDraft: '',
      showAllParticipants: showParticipants,
      scrollTop: 0,
      whiteboardOpen,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    remoteControl.session?.role,
    remoteControl.session?.sessionId,
    isMuted,
    isCameraOff,
    screenStream,
    raisedHands,
    participantId,
    showChat,
    showParticipants,
    whiteboardOpen,
  ]);

  const sendGuestInvite = async () => {
    if (!isHost || !activeWorkspace?.workspaceId || !meetingMeta?.id) return;
    const email = inviteEmailDraft.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setInviteError('Enter a valid email address.');
      return;
    }
    setInviteBusy(true);
    setInviteError(null);
    try {
      const updated = await meetingsService.addParticipants(
        activeWorkspace.workspaceId,
        meetingMeta.id,
        { guestEmails: [email] },
      );
      setMeetingMeta(updated);
      setInviteEmailDraft('');
      setInviteOpen(false);
      addToast(`Invitation sent to ${email}`);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Could not send invitation.');
    } finally {
      setInviteBusy(false);
    }
  };

  const peerNames = useMemo(() => {
    const m = new Map<string, string>();
    if (participantId) m.set(participantId, effectiveName);
    peers.forEach((p) => m.set(p.id, p.name));
    if (remoteControl.session?.controlledUserId && remoteControl.session.controlledName) {
      m.set(remoteControl.session.controlledUserId, remoteControl.session.controlledName);
    }
    return m;
  }, [
    participantId,
    effectiveName,
    peers,
    remoteControl.session?.controlledUserId,
    remoteControl.session?.controlledName,
  ]);

  const screenSharerId = useMemo(() => {
    if (screenStream && participantId) return participantId;
    for (const p of peers) {
      const remote = remoteStreams.get(p.id);
      if (remote?.screen?.getVideoTracks().length) return p.id;
    }
    return null;
  }, [screenStream, participantId, peers, remoteStreams]);

  const someoneElseSharing = Boolean(
    !screenStream &&
      peers.some((p) => {
        const remote = remoteStreams.get(p.id);
        return Boolean(remote?.screen?.getVideoTracks().length);
      }),
  );

  const panelOpen = showParticipants || showChat;
  const meetingTitle = joinGate?.title?.trim() || meetingMeta?.title?.trim() || `Meeting ${roomId}`;
  const isGuestJoin = !user;

  const controllingRemote =
    remoteControl.session?.role === 'controlling' && remoteControl.viewMode === 'remote';
  const controllingSelf =
    remoteControl.session?.role === 'controlling' && remoteControl.viewMode === 'self';
  const controlledPeerId = remoteControl.session?.controlledUserId ?? null;
  const controlledPeerName = remoteControl.session?.controlledName ?? null;

  /** Whose stage is in focus during remote control (or screen share otherwise). */
  const focusTileId = controllingRemote
    ? controlledPeerId
    : controllingSelf
      ? participantId
      : screenSharerId;

  const stageNameLabel = controllingRemote
    ? controlledPeerName
    : controllingSelf
      ? 'Me'
      : focusTileId
        ? focusTileId === participantId
          ? 'Me'
          : tiles.find((t) => t.id === focusTileId)?.name ?? null
        : null;

  const labeledTiles = useMemo(
    () =>
      tiles.map((t) => ({
        ...t,
        labelOverride:
          t.id === participantId
            ? 'Me'
            : controllingRemote && t.id === controlledPeerId
              ? controlledPeerName
              : null,
      })),
    [tiles, participantId, controllingRemote, controlledPeerId, controlledPeerName],
  );

  if (removedByHost) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center bg-[#F5F7FA] px-6 py-16 text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#94A3B8]">Samtal</p>
        <h1 className="mt-3 text-xl font-semibold text-[#151D2B]">Removed from meeting</h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-[#64748B]">
          {removedByHost.message}
        </p>
        <button
          type="button"
          onClick={() => {
            setRemovedByHost(null);
            navigate(user ? '/app/meetings' : '/');
          }}
          className="mt-8 inline-flex h-10 items-center justify-center rounded-full bg-[#016BE6] px-5 text-sm font-semibold text-white hover:bg-[#0059C4]"
        >
          {user ? 'Back to meetings' : 'Back to home'}
        </button>
      </div>
    );
  }

  if (!joined && joinGate && !joinGate.joinable) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center bg-[#F5F7FA] px-6 py-16 text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#94A3B8]">Samtal</p>
        <h1 className="mt-3 text-xl font-semibold text-[#151D2B]">{meetingTitle}</h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-[#64748B]">
          {joinGate.message ||
            (joinGate.code === 'MEETING_CANCELLED'
              ? 'This meeting was cancelled.'
              : 'This meeting has ended. The scheduled time has passed.')}
        </p>
        <button
          type="button"
          onClick={() => navigate(user ? '/app/meetings' : '/')}
          className="mt-8 inline-flex h-10 items-center justify-center rounded-full bg-[#016BE6] px-5 text-sm font-semibold text-white hover:bg-[#0059C4]"
        >
          {user ? 'Back to meetings' : 'Back to home'}
        </button>
      </div>
    );
  }

  if (needsRejoinScreen) {
    return (
      <MeetingRejoinScreen
        title={meetingTitle}
        displayName={effectiveName}
        isRejoining={rejoinBusy || isJoining}
        error={
          recoveryOutcome === 'auth_denied'
            ? 'You no longer have access to this meeting.'
            : recoveryOutcome === 'meeting_ended'
              ? 'This meeting has ended.'
              : joinError
        }
        onRejoin={() => {
          setJoinError(null);
          void (async () => {
            if (!guestToken && !getAccessToken()) {
              setIsJoining(true);
              try {
                await handleJoin();
              } finally {
                setIsJoining(false);
              }
              return;
            }
            await rejoinMeeting();
          })();
        }}
        onLeave={() => {
          allowLeaveRef.current = true;
          void (async () => {
            localStream?.getTracks().forEach((t) => t.stop());
            screenStream?.getTracks().forEach((t) => t.stop());
            await leaveMeeting();
            navigate(user ? '/app/meetings' : '/');
          })();
        }}
      />
    );
  }

  if (!joined) {
    return (
      <MeetingPreJoinScreen
        roomId={roomId}
        userName={displayName}
        onUserNameChange={(name) => {
          setDisplayName(name);
          if (name.trim()) setNameRemembered(false);
        }}
        nameEditable={!nameRemembered || !displayName.trim()}
        requireName={!nameRemembered && (isGuestJoin || !displayName.trim())}
        guestEmail={guestEmail}
        onGuestEmailChange={guestEmailLocked ? undefined : setGuestEmail}
        guestEmailLocked={guestEmailLocked}
        requireGuestEmail={isGuestJoin && guestEmailLocked}
        avatarUrl={user?.avatarUrl}
        avatarColor={user?.avatarColor}
        localStream={localStream}
        previewStream={cameraStream}
        background={background}
        mediaError={mediaError?.message ?? null}
        onRequestMedia={() => void startLocalMedia().catch(() => {})}
        isJoining={isJoining}
        isWaiting={waiting}
        isWaitingForHost={waitingForHost}
        isHostJoining={Boolean(user?.id && meetingMeta?.createdBy === user.id)}
        joinError={joinError}
        onJoin={() => void handleJoin()}
        onCancelWaiting={() => void leaveMeeting()}
        onBack={() => navigate(user ? '/app/meetings' : '/')}
        title={meetingTitle}
      />
    );
  }

  return (
    <div
      ref={stageRef}
      data-room-id={roomId}
      className="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden overflow-x-hidden bg-[#F7F9FC]"
    >
      {connectionState === 'reconnecting' ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[#FDE68A] bg-[#FFFBEB] px-3 py-2.5 text-[13px] text-[#92400E] sm:px-4"
        >
          <span className="min-w-0 font-semibold">
            {recoveryBannerCopy('reconnecting').title}
          </span>
        </div>
      ) : null}
      {/* Band 1 — compact header (overflow visible so invite/copy menu is not clipped) */}
      <header className="relative z-40 flex shrink-0 items-center gap-2 overflow-visible px-2 pt-2 sm:gap-3 sm:px-4 sm:pt-3 lg:px-5">
        <div className="relative z-40 min-w-0 flex-1 overflow-visible">
          <MeetingRoomHeader
            title={meetingTitle}
            participantCount={tiles.length}
            roomId={roomId}
            isHost={isHost}
            scheduledAt={meetingMeta?.scheduledAt}
            durationMinutes={meetingMeta?.duration}
            startedAt={meetingMeta?.startedAt}
            recording={showRecordingBadge}
            recordingElapsedMs={
              effectiveRecordingStartedAt
                ? Math.max(0, recordingTick - effectiveRecordingStartedAt)
                : 0
            }
            userName={effectiveName}
            avatarUrl={user?.avatarUrl}
            avatarColor={user?.avatarColor}
            onLeave={() => setLeavePromptOpen(true)}
            onOpenAppMenu={meetingShell?.openMobileNav}
            onOpenParticipants={() => {
              setShowChat(false);
              setShowParticipants(true);
            }}
            onInviteByEmail={
              isHost
                ? () => {
                    setInviteError(null);
                    setInviteOpen(true);
                  }
                : undefined
            }
          />
        </div>
        {remoteControl.session ? (
          <div className="hidden min-w-0 shrink sm:block">
            <RemoteControlBanner
              session={remoteControl.session}
              viewMode={remoteControl.viewMode}
              onStop={() => void remoteControl.stop()}
              onSwitchView={
                remoteControl.session.role === 'controlling'
                  ? (view) => void remoteControl.switchView(view)
                  : undefined
              }
            />
          </div>
        ) : null}
      </header>
      {remoteControl.session ? (
        <div className="shrink-0 px-2 pt-1 sm:hidden">
          <RemoteControlBanner
            session={remoteControl.session}
            viewMode={remoteControl.viewMode}
            onStop={() => void remoteControl.stop()}
            onSwitchView={
              remoteControl.session.role === 'controlling'
                ? (view) => void remoteControl.switchView(view)
                : undefined
            }
          />
        </div>
      ) : null}

      {/* Band 2 — video/whiteboard (+ chat/participants panel on xl when open) */}
      <div
        className={cn(
          'grid min-h-0 min-w-0 flex-1 gap-2 overflow-hidden overflow-x-hidden px-2 pt-1.5 sm:gap-3 sm:px-4 sm:pt-2 lg:px-5',
          panelOpen ? 'xl:grid-cols-[minmax(0,1fr)_minmax(280px,320px)]' : 'grid-cols-1',
        )}
      >
        <div className="relative min-h-0 min-w-0 overflow-hidden overflow-x-auto sm:overflow-x-hidden rounded-xl bg-[#EEF2F7] sm:rounded-2xl">
          {whiteboardOpen && socket ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-sm text-[#5B6B82]">
                  <span className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-[#016BE6] border-t-transparent" />
                  Loading whiteboard…
                </div>
              }
            >
            <WhiteboardStage
              socket={socket}
              roomId={roomId}
              participantId={participantId}
              userName={effectiveName}
              onClose={() => {
                if (isOpener()) announceClose();
                else addToast('Only the person who opened the whiteboard can close it for everyone');
              }}
              addToast={addToast}
            />
            </Suspense>
          ) : (
            <>
              <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden p-1 sm:p-2">
                {stageNameLabel ? (
                  <div className="mb-1 flex shrink-0 items-center gap-2 px-0.5 sm:mb-1.5">
                    <p className="truncate text-[12px] font-semibold text-[#121B29] sm:text-[13px]">
                      {stageNameLabel}
                    </p>
                    {controllingRemote ? (
                      <span className="shrink-0 rounded-full bg-[#E8F1FF] px-2 py-0.5 text-[10px] font-semibold text-[#016BE6]">
                        Controlling
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {focusTileId ? (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 sm:gap-2">
                    {(() => {
                      const focusTile = labeledTiles.find((t) => t.id === focusTileId);
                      const others = labeledTiles.filter((t) => t.id !== focusTileId);
                      if (!focusTile) return null;
                      return (
                        <>
                          <VideoTile
                            participant={focusTile}
                            isScreenShare={
                              focusTile.isScreenShare || Boolean(screenSharerId === focusTileId)
                            }
                            className="min-h-0 min-w-0 flex-1"
                          />
                          {others.length > 0 ? (
                            <div className="flex min-w-0 shrink-0 gap-2 overflow-x-auto overscroll-x-contain pb-0.5 scrollbar-none">
                              {others.map((p) => (
                                <button
                                  key={p.id}
                                  type="button"
                                  className="shrink-0"
                                  onClick={() => {
                                    if (
                                      !remoteControl.session ||
                                      remoteControl.session.role !== 'controlling'
                                    ) {
                                      return;
                                    }
                                    if (p.id === participantId) {
                                      void remoteControl.switchView('self');
                                    } else if (p.id === controlledPeerId) {
                                      void remoteControl.switchView('remote');
                                    }
                                  }}
                                >
                                  <VideoTile
                                    participant={p}
                                    isScreenShare={p.isScreenShare}
                                    className="h-20 w-28 sm:h-28 sm:w-44"
                                  />
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </>
                      );
                    })()}
                  </div>
                ) : (
                  <MeetingVideoGrid
                    tiles={labeledTiles}
                    onOpenParticipants={() => {
                      setShowChat(false);
                      setShowParticipants(true);
                    }}
                  />
                )}
              </div>

              <ReactionOverlay
                reactions={activeReactions}
                peerNames={peerNames}
                ownParticipantId={participantId}
                ownUserName={
                  controllingRemote && controlledPeerName ? controlledPeerName : effectiveName
                }
              />
            </>
          )}
        </div>

        {panelOpen ? (
          <aside className="hidden min-h-0 min-w-0 flex-col gap-3 overflow-hidden xl:flex">
            {showParticipants ? (
              <div className={cn('min-h-0', showChat ? 'flex-[0.55]' : 'flex-1')}>
                <ParticipantsPanel
                  participants={panelPeople}
                  waiting={waitingList}
                  isHostViewer={isHostViewer}
                  remoteControlPendingId={
                    remoteControl.outgoingStatus === 'sent'
                      ? remoteControl.outgoingTargetId
                      : null
                  }
                  onParticipantAction={(id, action) => void handleParticipantAction(id, action)}
                  onAdmitWaiting={handleAdmitWaiting}
                  onDenyWaiting={handleDenyWaiting}
                  onClose={() => setShowParticipants(false)}
                />
              </div>
            ) : null}
            {showChat ? (
              <div className={cn('min-h-0', showParticipants ? 'flex-[0.45]' : 'flex-1')}>
                <MeetingChatPanel
                  roomId={roomId}
                  peerId={participantId}
                  userId={effectiveUserId ?? ''}
                  userName={effectiveName}
                  chatDisabled={chatDisabled && !controllingRemote}
                  actingAsName={controllingRemote ? controlledPeerName : null}
                  onSendOverride={
                    controllingRemote
                      ? (text) => {
                          void remoteControl.sendAction('SEND_CHAT', { content: text });
                        }
                      : undefined
                  }
                  onClose={() => setShowChat(false)}
                />
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>

      {/* Band 3 — controls always at bottom; overflow visible so More menu can open upward */}
      <div className="sticky bottom-0 z-50 shrink-0 overflow-visible border-t border-[#E8ECF1]/80 bg-[#F7F9FC]/95 px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-md sm:px-4 sm:pt-2 lg:px-5">
        <ConferenceControlBar
          muted={
            controllingRemote ? Boolean(remoteControl.remoteUiState?.isMuted) : isMuted
          }
          cameraOff={
            controllingRemote
              ? Boolean(remoteControl.remoteUiState?.isCameraOff)
              : isCameraOff
          }
          handRaised={
            controllingRemote
              ? Boolean(remoteControl.remoteUiState?.isHandRaised)
              : raisedHands.has(participantId)
          }
          sharing={
            controllingRemote
              ? Boolean(remoteControl.remoteUiState?.isSharingScreen)
              : !!screenStream
          }
          recording={isRecording}
          recordingBusy={isRecordingBusy}
          whiteboardOpen={whiteboardOpen}
          participantsOpen={showParticipants}
          chatOpen={showChat}
          chatUnread={unreadChat}
          canEndMeeting={isHost && !controllingRemote}
          canRecord={isHost && !controllingRemote}
          canLock={isHost && !controllingRemote}
          meetingLocked={meetingLocked}
          shareDisabled={someoneElseSharing && !controllingRemote}
          shareDisabledReason="Someone else is sharing"
          onToggleMute={
            controllingRemote
              ? () => void remoteControl.sendAction('TOGGLE_MUTE')
              : () => void handleToggleMute()
          }
          onToggleCamera={
            controllingRemote
              ? () => void remoteControl.sendAction('TOGGLE_CAMERA')
              : () => void handleToggleCamera()
          }
          onToggleHand={
            controllingRemote
              ? () =>
                  void remoteControl.sendAction(
                    remoteControl.remoteUiState?.isHandRaised ? 'LOWER_HAND' : 'RAISE_HAND',
                  )
              : () => toggleRaiseHand()
          }
          onToggleShare={
            controllingRemote
              ? () =>
                  void remoteControl.sendAction(
                    remoteControl.remoteUiState?.isSharingScreen
                      ? 'STOP_SCREEN_SHARE'
                      : 'START_SCREEN_SHARE',
                  )
              : () => void handleShareScreen()
          }
          onToggleRecording={
            isHost && !controllingRemote
              ? isRecording
                ? () => void stopRecording()
                : () => void startRecording()
              : undefined
          }
          onToggleWhiteboard={
            controllingRemote ? () => undefined : handleToggleWhiteboard
          }
          onToggleParticipants={
            controllingRemote
              ? () => {
                  const next = !showParticipants;
                  setShowParticipants(next);
                  if (next) setShowChat(false);
                  void remoteControl.sendAction(
                    next ? 'OPEN_PARTICIPANTS' : 'CLOSE_PARTICIPANTS',
                  );
                }
              : () => {
                  setShowParticipants((open) => {
                    const next = !open;
                    if (next) setShowChat(false);
                    return next;
                  });
                }
          }
          onToggleChat={
            controllingRemote
              ? () => {
                  const next = !showChat;
                  setShowChat(next);
                  if (next) setShowParticipants(false);
                  void remoteControl.sendAction(next ? 'OPEN_CHAT' : 'CLOSE_CHAT');
                }
              : () => {
                  setShowChat((open) => {
                    const next = !open;
                    if (next) setShowParticipants(false);
                    return next;
                  });
                }
          }
          onSendReaction={
            controllingRemote
              ? (emoji) => void remoteControl.sendAction('SEND_REACTION', { reaction: emoji })
              : sendReaction
          }
          onOpenDevices={
            controllingRemote ? undefined : () => setDeviceSettingsOpen(true)
          }
          backgroundActive={background.isActive}
          onOpenBackgrounds={
            controllingRemote ? undefined : () => setBackgroundPickerOpen((v) => !v)
          }
          onToggleLock={
            isHost && !controllingRemote ? () => handleToggleLock() : undefined
          }
          onLeave={() => setLeavePromptOpen(true)}
          onEndCall={() => void handleEndMeeting()}
          userName={controllingRemote && controlledPeerName ? controlledPeerName : effectiveName}
        />
      </div>

      {sharePromptOpen && joined && !screenStream && !controllingRemote ? (
        <div className="fixed inset-x-0 bottom-[5.25rem] z-[60] flex justify-center px-3 sm:bottom-[5.75rem]">
          <div
            role="dialog"
            aria-label="Share your screen"
            className="flex w-full max-w-sm items-center gap-3 rounded-2xl border border-[#E8ECF1] bg-white p-3 shadow-[0_8px_30px_rgba(15,23,42,0.16)]"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#EEE9FF] text-[#6B3FA0]">
              <MonitorUp className="size-4" />
            </span>
            <p className="min-w-0 flex-1 text-[12px] font-semibold text-[#151D2B]">
              Ready to present your screen?
            </p>
            <button
              type="button"
              onClick={() => {
                setSharePromptOpen(false);
                void handleShareScreen();
              }}
              className="h-9 shrink-0 rounded-xl bg-[#016BE6] px-3 text-[12px] font-semibold text-white hover:bg-[#0159C7]"
            >
              Share screen
            </button>
            <button
              type="button"
              onClick={() => setSharePromptOpen(false)}
              className="h-9 shrink-0 rounded-xl px-2 text-[12px] font-semibold text-[#64748B] hover:bg-[#F1F5F9]"
            >
              Not now
            </button>
          </div>
        </div>
      ) : null}

      {backgroundPickerOpen && !controllingRemote ? (
        <div className="fixed inset-x-0 bottom-[5.25rem] z-[60] flex justify-center px-3 sm:inset-x-auto sm:right-4 sm:bottom-[5.75rem] sm:px-0">
          <BackgroundEffectPicker
            effect={background.effect}
            onSelect={background.setEffect}
            onClose={() => setBackgroundPickerOpen(false)}
            status={background.status}
            error={background.error}
            onOpen={background.preload}
          />
        </div>
      ) : null}

      <MeetingDeviceSettings
        open={deviceSettingsOpen}
        onClose={() => setDeviceSettingsOpen(false)}
        audioInputId={audioInputId}
        audioOutputId={audioOutputId}
        videoInputId={videoInputId}
        onSelectMic={(id) => void handleSelectMic(id)}
        onSelectSpeaker={(id) => void handleSelectSpeaker(id)}
        onSelectCamera={(id) => void handleSelectCamera(id)}
      />

      {panelOpen ? (
        // Phone / tablet: a real bottom sheet above the control bar, sized with
        // dvh so it shrinks with the on-screen keyboard and keeps the input visible.
        <div className="fixed inset-0 z-[75] xl:hidden">
          <button
            type="button"
            className="absolute inset-0 bg-black/40"
            aria-label="Close panel"
            onClick={() => {
              setShowParticipants(false);
              setShowChat(false);
            }}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={showChat ? 'Meeting chat' : 'Participants'}
            className="absolute inset-x-0 bottom-0 flex h-[min(85dvh,calc(100dvh-3rem))] flex-col overflow-hidden rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] shadow-[0_-12px_40px_rgba(15,23,42,0.16)] sm:inset-x-auto sm:right-3 sm:bottom-3 sm:h-[min(80dvh,640px)] sm:w-[400px] sm:rounded-2xl"
          >
          <div className="flex shrink-0 justify-center pt-2 sm:hidden" aria-hidden>
            <span className="h-1 w-10 rounded-full bg-[#CBD5E1]" />
          </div>
          {showParticipants ? (
            <div className={cn('min-h-0 p-2', showChat ? 'hidden' : 'flex-1')}>
            <ParticipantsPanel
              participants={panelPeople}
              waiting={waitingList}
              isHostViewer={isHostViewer}
              remoteControlPendingId={
                remoteControl.outgoingStatus === 'sent' ? remoteControl.outgoingTargetId : null
              }
              onParticipantAction={(id, action) => void handleParticipantAction(id, action)}
              onAdmitWaiting={handleAdmitWaiting}
              onDenyWaiting={handleDenyWaiting}
              onClose={() => setShowParticipants(false)}
            />
            </div>
          ) : null}
          {showChat ? (
            <div className="min-h-0 flex-1">
            <MeetingChatPanel
              variant="sheet"
              roomId={roomId}
              peerId={participantId}
              userId={effectiveUserId ?? ''}
              userName={effectiveName}
              chatDisabled={chatDisabled && !controllingRemote}
              actingAsName={controllingRemote ? controlledPeerName : null}
              onSendOverride={
                controllingRemote
                  ? (text) => {
                      void remoteControl.sendAction('SEND_CHAT', { content: text });
                    }
                  : undefined
              }
              onClose={() => setShowChat(false)}
            />
            </div>
          ) : null}
          </div>
        </div>
      ) : null}

      {inviteOpen && isHost ? (
        <div className="fixed inset-0 z-[11000] flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4">
          <div className="w-full max-w-md rounded-t-2xl border border-[#E8ECF1] bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-2xl">
            <h2 className="text-[16px] font-bold text-[#151D2B]">Invite guest by email</h2>
            <p className="mt-2 text-[13px] text-[#6F7B8C]">
              Guests receive a join link. Their email is stored as invited; they enter a name to join.
            </p>
            <label className="mt-4 block text-[12px] font-semibold text-[#475569]">
              Email
              <input
                type="email"
                value={inviteEmailDraft}
                onChange={(e) => setInviteEmailDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void sendGuestInvite();
                  }
                }}
                placeholder="guest@example.com"
                className="mt-1 h-12 w-full rounded-xl border border-[#E1E7EE] px-3 text-[16px] outline-none focus:border-[#016BE6] sm:h-10 sm:text-[13px]"
                autoFocus
              />
            </label>
            {inviteError ? <p className="mt-2 text-[12px] text-[#DC2626]">{inviteError}</p> : null}
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
              <button
                type="button"
                disabled={inviteBusy}
                onClick={() => {
                  setInviteOpen(false);
                  setInviteError(null);
                }}
                className="h-12 rounded-xl border border-[#E1E7EE] px-4 text-[14px] font-semibold text-[#334155] hover:bg-[#F8FAFC] sm:h-10 sm:text-[12px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={inviteBusy || !inviteEmailDraft.trim()}
                onClick={() => void sendGuestInvite()}
                className="h-12 rounded-xl bg-[#016BE6] px-4 text-[14px] font-semibold text-white hover:bg-[#0056EF] disabled:opacity-60 sm:h-10 sm:text-[12px]"
              >
                {inviteBusy ? 'Sending…' : 'Send invitation'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {leavePromptOpen ? (
        <div className="fixed inset-0 z-[11000] flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="leave-meeting-title"
            className="w-full max-w-md rounded-t-2xl border border-[#E8ECF1] bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl sm:rounded-2xl"
          >
            <h2 id="leave-meeting-title" className="text-[16px] font-bold text-[#151D2B]">
              Leave this meeting?
            </h2>
            <p className="mt-2 text-[13px] text-[#6F7B8C]">
              Are you sure you want to leave the meeting? You can rejoin later with the meeting
              link.
            </p>
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
              <button
                type="button"
                onClick={cancelBlockedLeave}
                className="h-12 rounded-xl border border-[#E1E7EE] px-4 text-[14px] font-semibold text-[#334155] hover:bg-[#F8FAFC] sm:h-10 sm:text-[12px]"
              >
                Stay in meeting
              </button>
              <button
                type="button"
                onClick={() => void confirmBlockedLeave()}
                className="h-12 rounded-xl bg-[#DC2626] px-4 text-[14px] font-semibold text-white hover:bg-[#B91C1C] sm:h-10 sm:text-[12px]"
              >
                Leave meeting
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {remoteControl.incoming ? (
        <ControlRequestDialog
          request={remoteControl.incoming}
          roomId={roomId}
          onAccept={() => void remoteControl.accept()}
          onDecline={() => void remoteControl.decline()}
        />
      ) : null}

      {pendingRemoteShare ? (
        <div className="fixed top-16 left-1/2 z-[55] w-[calc(100%-1.5rem)] max-w-md -translate-x-1/2 rounded-xl border border-[#BFDBFE] bg-white px-4 py-3 shadow-2xl">
          <div className="flex items-start gap-3">
            <MonitorUp className="mt-0.5 size-[18px] shrink-0 text-[#016BE6]" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold text-[#151D2B]">Share your screen?</p>
              <p className="mt-0.5 text-[11px] text-[#6F7B8C]">
                Someone controlling your meeting asked to present. Choose a window or screen on your device.
              </p>
              <div className="mt-2.5 flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPendingRemoteShare(false);
                    void handleShareScreen();
                  }}
                  className="rounded-lg bg-[#016BE6] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#0056EF]"
                >
                  Choose screen
                </button>
                <button
                  type="button"
                  onClick={() => setPendingRemoteShare(false)}
                  className="rounded-lg border border-[#E1E7EE] px-3 py-1.5 text-[11px] font-semibold text-[#334155] hover:bg-[#F8FAFC]"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {unsavedRecording ? (
        <section
          role="alert"
          className="fixed right-4 bottom-4 z-[10001] w-[min(26rem,calc(100vw-2rem))] rounded-xl border border-[#FECACA] bg-white p-4 shadow-xl"
        >
          <h2 className="text-[13px] font-semibold text-[#151D2B]">
            Recording was not saved to the portal
          </h2>
          <p className="mt-1 break-words text-[12px] text-[#64748B]">
            {recordingSaveError || 'The upload failed.'} The recording is still available on this screen.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isRecordingBusy}
              onClick={() => void recoverFailedRecording('retry')}
              className="rounded-lg bg-[#016BE6] px-3 py-2 text-[12px] font-semibold text-white hover:bg-[#0056EF] disabled:opacity-60"
            >
              {isRecordingBusy ? 'Retrying…' : 'Retry upload'}
            </button>
            <button
              type="button"
              onClick={() => void recoverFailedRecording('download')}
              className="rounded-lg border border-[#E1E7EE] px-3 py-2 text-[12px] font-semibold text-[#334155] hover:bg-[#F8FAFC]"
            >
              Download a copy
            </button>
          </div>
        </section>
      ) : null}

      <div
        className="pointer-events-none fixed top-3 left-1/2 z-[10000] flex w-[min(420px,calc(100vw-1.5rem))] -translate-x-1/2 flex-col items-center gap-2"
        aria-live="polite"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role="status"
            className="pointer-events-auto flex w-fit max-w-full items-center gap-2 rounded-[3px] border border-[#016BE6] bg-white py-1.5 pl-3 pr-1 text-[13px] font-medium text-[#151D2B] shadow-[0_4px_16px_rgba(1,107,230,0.12)]"
          >
            {t.tone === 'recording' ? (
              <span className="relative flex size-2.5 shrink-0" aria-hidden>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#DC2626] opacity-60" />
                <span className="relative inline-flex size-2.5 rounded-full bg-[#DC2626]" />
              </span>
            ) : null}
            <span className="min-w-0 break-words">{t.message}</span>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              className="flex size-6 shrink-0 items-center justify-center rounded-[2px] text-[#016BE6] hover:bg-[#E8F1FF]"
              aria-label="Dismiss notification"
            >
              <X className="size-3.5" strokeWidth={2.25} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
