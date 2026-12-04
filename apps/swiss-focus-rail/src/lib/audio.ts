// ---------------------------------------------------------------------------
// Train audio — synthesised with the Web Audio API, no asset files.
//
//   • ambience: looping low-pass-filtered brown noise = the rumble/white-noise
//     of a moving train, with a slow "chug" modulation for a sense of motion.
//   • arrival chime: a two-tone station ding (like an SBB platform announcement)
//     played when the train pulls into a station.
//
// The AudioContext can only start after a user gesture, so it's created lazily
// and resumed on the first call (which always originates from a click).
// ---------------------------------------------------------------------------

let ctx: AudioContext | null = null;
let ambience: { stop: () => void } | null = null;

function getCtx(): AudioContext {
  if (!ctx) {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new Ctor();
  }
  return ctx;
}

/** True once the context exists and is running. */
export function audioReady(): boolean {
  return !!ctx && ctx.state === "running";
}

/** Start (or keep) the looping train rumble. Idempotent. */
export async function startAmbience(): Promise<void> {
  const ac = getCtx();
  try { await ac.resume(); } catch { /* ignore */ }
  if (ambience) return;

  // Brown noise: integrated white noise → low, rumbly spectrum.
  const seconds = 3;
  const buffer = ac.createBuffer(1, seconds * ac.sampleRate, ac.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < data.length; i++) {
    const white = Math.random() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    data[i] = last * 3.2;
  }

  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.loop = true;

  const lp = ac.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 380;

  const gain = ac.createGain();
  gain.gain.value = 0.0;
  gain.gain.linearRampToValueAtTime(0.13, ac.currentTime + 1.2); // fade in

  // Slow "chug" — gentle amplitude wobble so it feels like a moving train.
  const lfo = ac.createOscillator();
  lfo.type = "sine";
  lfo.frequency.value = 1.4;
  const lfoGain = ac.createGain();
  lfoGain.gain.value = 0.03;
  lfo.connect(lfoGain).connect(gain.gain);

  src.connect(lp).connect(gain).connect(ac.destination);
  src.start();
  lfo.start();

  ambience = {
    stop: () => {
      const t = ac.currentTime;
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(gain.gain.value, t);
      gain.gain.linearRampToValueAtTime(0, t + 0.6); // fade out
      try { src.stop(t + 0.7); } catch { /* ignore */ }
      try { lfo.stop(t + 0.7); } catch { /* ignore */ }
    },
  };
}

/** Stop the ambience rumble (fades out). */
export function stopAmbience(): void {
  ambience?.stop();
  ambience = null;
}

/** A two-tone station arrival chime. No-op if audio isn't running. */
export function playArrivalChime(): void {
  if (!ctx || ctx.state !== "running") return;
  const ac = ctx;
  const now = ac.currentTime;
  const tone = (freq: number, start: number, dur: number, peak = 0.22) => {
    const osc = ac.createOscillator();
    osc.type = "sine";
    osc.frequency.value = freq;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, now + start);
    g.gain.linearRampToValueAtTime(peak, now + start + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0008, now + start + dur);
    osc.connect(g).connect(ac.destination);
    osc.start(now + start);
    osc.stop(now + start + dur + 0.05);
  };
  // Descending major third, the classic "bing-bong".
  tone(659.25, 0, 0.55);     // E5
  tone(523.25, 0.26, 0.85);  // C5
}
