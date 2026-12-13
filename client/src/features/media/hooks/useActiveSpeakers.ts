import { useEffect, useRef, useState } from 'react';

type SpeakerSource = { id: string; stream: MediaStream | null };

/** RMS level (0..1) above which a voice counts as speaking. */
const SPEAK_ON = 0.035;
/** Lower level to stay "speaking" (hysteresis — no flicker between words). */
const SPEAK_HOLD = 0.02;
/** Keep the ring on this long after the voice drops, so it doesn't blink. */
const RELEASE_MS = 700;
const POLL_MS = 150;

/** Pure: next speaking state from a level sample. Exported for tests. */
export function nextSpeakingState(
  wasSpeaking: boolean,
  level: number,
  quietSinceMs: number | null,
  nowMs: number,
): { speaking: boolean; quietSinceMs: number | null } {
  if (level >= SPEAK_ON || (wasSpeaking && level >= SPEAK_HOLD)) {
    return { speaking: true, quietSinceMs: null };
  }
  if (!wasSpeaking) return { speaking: false, quietSinceMs: null };
  const since = quietSinceMs ?? nowMs;
  return nowMs - since >= RELEASE_MS
    ? { speaking: false, quietSinceMs: null }
    : { speaking: true, quietSinceMs: since };
}

/**
 * Who is talking right now, measured from each participant's audio track
 * (local mic + every remote audio stream). One shared AudioContext, a cheap
 * timer instead of the deprecated ScriptProcessor, and the audio graph is
 * only rebuilt when the set of audio tracks changes.
 */
export const useActiveSpeakers = (sources: SpeakerSource[]): Set<string> => {
  const [active, setActive] = useState<Set<string>>(() => new Set());
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  // Rebuild only when the participant↔audio-track mapping changes.
  const key = sources
    .map((s) => {
      const t = s.stream?.getAudioTracks().find((tr) => tr.readyState === 'live');
      return t ? `${s.id}:${t.id}` : '';
    })
    .filter(Boolean)
    .sort()
    .join('|');

  useEffect(() => {
    if (!key) {
      setActive((prev) => (prev.size ? new Set() : prev));
      return;
    }
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    let ctx: AudioContext;
    try {
      ctx = new Ctx();
    } catch {
      return;
    }

    const meters: Array<{
      id: string;
      source: MediaStreamAudioSourceNode;
      analyser: AnalyserNode;
      buf: Float32Array<ArrayBuffer>;
      speaking: boolean;
      quietSince: number | null;
    }> = [];

    for (const s of sourcesRef.current) {
      const track = s.stream?.getAudioTracks().find((tr) => tr.readyState === 'live');
      if (!track) continue;
      try {
        // Analyse only the audio track (never routed to the speakers here).
        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        meters.push({
          id: s.id,
          source,
          analyser,
          buf: new Float32Array(analyser.fftSize),
          speaking: false,
          quietSince: null,
        });
      } catch (err) {
        console.warn('[Meeting] speaking detector could not attach', s.id, err);
      }
    }

    // Browsers may start the context suspended until a user gesture.
    const resume = () => {
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    };
    resume();
    window.addEventListener('pointerdown', resume);
    window.addEventListener('keydown', resume);

    const timer = window.setInterval(() => {
      if (ctx.state !== 'running') return;
      const now = performance.now();
      let changed = false;
      for (const m of meters) {
        m.analyser.getFloatTimeDomainData(m.buf);
        let sum = 0;
        for (let i = 0; i < m.buf.length; i++) sum += m.buf[i] * m.buf[i];
        const level = Math.sqrt(sum / m.buf.length);
        const next = nextSpeakingState(m.speaking, level, m.quietSince, now);
        if (next.speaking !== m.speaking) changed = true;
        m.speaking = next.speaking;
        m.quietSince = next.quietSinceMs;
      }
      if (changed) {
        setActive(new Set(meters.filter((m) => m.speaking).map((m) => m.id)));
      }
    }, POLL_MS);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pointerdown', resume);
      window.removeEventListener('keydown', resume);
      for (const m of meters) {
        m.source.disconnect();
        m.analyser.disconnect();
      }
      if (ctx.state !== 'closed') void ctx.close().catch(() => {});
      setActive(new Set());
    };
  }, [key]);

  return active;
};
