/**
 * The whole conversion, in the browser: optional clean re-encode (WebCodecs, through Mediabunny), then the
 * container patches from ./patch, then a read-back check. Mirrors the desktop app's `make` flow and lab mode.
 */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacket,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  canEncodeAudio,
  canEncodeVideo,
} from "mediabunny";
import { DEFAULT_PATCH, OqmError, confirmVideoOnly, isPatchReady, patchVideo, type Check, type PatchOptions } from "./patch";

import { silentTail } from "./silentTail";

export type SizeMode = "original" | "short-720" | "short-1080" | "short-1440" | "short-2160";
export type RateMode = "quantizer" | "bitrate" | "very-high" | "high";

export type EncodeOptions = {
  reencode: boolean;
  codec: "avc" | "hevc";
  rate: RateMode;
  /** Like FFmpeg's CRF: lower is better. 0-51. */
  quantizer: number;
  /** Used when rate = "bitrate", quantizer fallback uses a size/frame-rate estimate. */
  mbps: number;
  size: SizeMode;
  /** null preserves timing; source-max-60 caps high-rate sources without duplicating lower-rate frames. */
  fps: number | "source-max-60" | null;
  /** Seconds between keyframes. 0 = one keyframe at the start only (long GOP, like the reference tool). */
  keyframeSec: number;
  audioKbps: number;
  hardware: "no-preference" | "prefer-hardware" | "prefer-software";
};

export type Recipe = { method?: "legacy" | "silent-tail"; encode: EncodeOptions; patch: PatchOptions };

export const DEFAULT_ENCODE: EncodeOptions = {
  reencode: true,
  codec: "avc",
  rate: "quantizer",
  quantizer: 17,
  mbps: 20,
  size: "original",
  fps: null,
  keyframeSec: 2,
  audioKbps: 320,
  hardware: "no-preference",
};

/** Silent-tail is the website default; encode first so supported MOV inputs become compatible H.264/AAC MP4. */
export const DEFAULT_RECIPE: Recipe = { method: "silent-tail", encode: DEFAULT_ENCODE, patch: { ...DEFAULT_PATCH, enabled: [] } };

/** Compare effective settings, not JSON property order or options the selected method does not use. */
export function sameRecipe(a: Recipe, b: Recipe): boolean {
  const method = a.method ?? "legacy";
  if (method !== (b.method ?? "legacy") || a.encode.reencode !== b.encode.reencode) return false;
  if (a.encode.reencode) {
    const keys: (keyof EncodeOptions)[] = ["codec", "rate", "size", "fps", "keyframeSec", "audioKbps", "hardware"];
    if (a.encode.rate === "quantizer") keys.push("quantizer");
    if (a.encode.rate === "bitrate") keys.push("mbps");
    if (keys.some(key => a.encode[key] !== b.encode[key])) return false;
  }
  if (method === "silent-tail") return true;
  const keys: (keyof Omit<PatchOptions, "enabled">)[] = ["inflate", "dummySize", "encoderTag", "trailingBytes"];
  return keys.every(key => a.patch[key] === b.patch[key])
    && JSON.stringify([...new Set(a.patch.enabled)].sort()) === JSON.stringify([...new Set(b.patch.enabled)].sort());
}

export type StageId = "start" | "read" | "decode" | "encode" | "remux" | "keep-original" | "patch" | "verify" | "output";
export type Stage = { id: StageId; label: string; progress: number | null };

/** Codecs an MP4 can keep as-is when this browser can't rebuild the video. */
const KEEPABLE = ["avc", "hevc"];

/** This machine lacks a decoder or encoder; the file itself may still be fine to patch. */
class CannotReencode extends OqmError {}
class UnsupportedHdrReencode extends OqmError {}

export type ConvertResult = {
  /** Set when this machine couldn't re-encode, so the original video was kept. */
  fallback?: string;
  alphaWarning?: string;
  generatedSilence?: boolean;
  blob: Blob;
  checks: Check[];
  applied: string[];
  skipped: string[];
  notes: string[];
  info: { width: number; height: number; fps: number; codec: string; mbps: number; duration: number; reencoded: boolean };
};

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

type Probe = { videoCodec: string; width: number; height: number; fps: number; duration: number; codec: string; packets: number; hasAudio: boolean; channels: number; alpha: boolean; audioReady: boolean; mbps: number; hdr: boolean; color: VideoColorSpaceInit };

class UnreadableInput extends OqmError {}

function videoSource(blob: Blob) {
  // Android file providers can fail on streaming reads while bounded slices still work.
  const android = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  return new BlobSource(blob, { useStreamReader: !android });
}

async function probe(blob: Blob): Promise<Probe> {
  const input = new Input({ source: videoSource(blob), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new OqmError("No video track found in this file.");
    const stats = await video.computePacketStats();
    const audio = await input.getPrimaryAudioTrack();
    if (!audio && (await input.getAudioTracks()).length) throw new OqmError("Unable to select the existing audio. Export with stereo AAC audio.");
    const videoCodec = await video.getCodec() ?? "unknown";
    return {
      videoCodec,
      width: await video.getDisplayWidth(),
      height: await video.getDisplayHeight(),
      fps: stats.averagePacketRate,
      // Conversion rebases the first presented track to zero. An empty leading
      // edit on a video-only export must not become extra silence at the end.
      duration: await video.computeDuration() - (audio ? 0 : Math.max(0, await video.getFirstTimestamp())),
      codec: (await video.getCodecParameterString()) ?? videoCodec,
      packets: stats.packetCount,
      hasAudio: !!audio,
      alpha: videoCodec === "prores" && await video.canBeTransparent(),
      audioReady: audio?.numberOfChannels === 2 && await audio.getCodecParameterString() === "mp4a.40.2",
      channels: audio ? await audio.getNumberOfChannels() : 0,
      mbps: stats.averageBitrate / 1e6,
      hdr: await video.hasHighDynamicRange(),
      color: await video.getColorSpace(),
    };
  } catch (error) {
    if (error instanceof OqmError) throw error;
    throw new UnreadableInput("This file couldn't be read as a video. Save it to Downloads and select it again from Files. If that fails, export a fresh SDR H.264 MP4 with AAC stereo audio.");
  } finally {
    input.dispose();
  }
}

export function targetSize(src: Pick<Probe, "width" | "height">, mode: SizeMode): { width?: number; height?: number } {
  if (mode === "original") return {};
  const target = Number(mode.split("-")[1]);
  const short = Math.min(src.width, src.height);
  if (short <= target) return {};
  const scale = target / short;
  return { width: even(src.width * scale), height: even(src.height * scale) };
}

export function targetFrameRate(sourceFps: number, mode: EncodeOptions["fps"]): number | undefined {
  if (mode === "source-max-60") return sourceFps > 60 ? 60 : undefined;
  return mode ?? undefined;
}

function quality(e: EncodeOptions, width: number, height: number, fps: number): Quality {
  // Bitrate fallback for browsers without quantizer encoding: ~0.25 bits per pixel per frame, capped at 40 Mbps.
  const fallback = Math.min(40e6, Math.round(width * height * fps * 0.25));
  if (e.rate === "quantizer") return new Quality({ quantizer: e.quantizer, bitrate: fallback });
  if (e.rate === "bitrate") return new Quality({ bitrate: Math.round(e.mbps * 1e6) });
  return new Quality(e.rate);
}

let proresDecoderReady: Promise<void> | undefined;

/** Load the local software decoder only for ProRes inputs, before capability checks cache their result. */
export async function prepareInputDecoders(input: Input, onStage: (s: Stage) => void = () => {}, signal?: AbortSignal) {
  onStage({ id: "decode", label: "Checking input codecs", progress: null });
  const video = await input.getPrimaryVideoTrack();
  if (video?.codec === "prores") {
    onStage({ id: "decode", label: "Loading ProRes support", progress: null });
    proresDecoderReady ??= import("@mediabunny/prores")
      .then(({ registerProresDecoder }) => { registerProresDecoder(); })
      .catch((error) => { proresDecoderReady = undefined; throw error; });
    try {
      await proresDecoderReady;
    } catch {
      throw new OqmError("ProRes support couldn't load. Check your connection and retry, or export an H.264 MP4 with AAC audio.");
    }
  }
  if (signal?.aborted) throw new OqmError("Stopped.");
  if (video && !(await video.canDecode())) {
    const codec = (await video.getCodecParameterString()) ?? video.codec ?? "unknown";
    const name = video.codec === "hevc" ? "HEVC / H.265" : video.codec === "avc" ? "H.264" : codec;
    throw new CannotReencode(`This file contains ${name} video (${codec}), which this browser can't decode on this device. Export an SDR H.264 MP4 with AAC audio, try another browser, or use the desktop app.`);
  }
  const audio = await input.getPrimaryAudioTrack();
  if (audio && !(await audio.canDecode())) {
    throw new CannotReencode(`This browser can't decode the ${audio.codec ?? "unknown"} audio. Export with AAC audio, or use the desktop app. Your audio hasn't been removed.`);
  }
}

// One complete AAC-LC stereo silence access unit, 1024 samples at 48 kHz.
// No encoder, decoded PCM allocation, or additional video pass is needed.
async function writeSilence(source: EncodedAudioPacketSource, duration: number, signal?: AbortSignal) {
  const rate = 48000;
  const frame = Uint8Array.of(0x21, 0x10, 0, 0, 0, 0x1c);
  const decoderConfig = { codec: "mp4a.40.2", numberOfChannels: 2, sampleRate: rate, description: Uint8Array.of(0x11, 0x90) };
  const samples = Math.ceil(duration * rate);
  for (let i = 0; i < samples; i += 1024) {
    if (signal?.aborted) throw new OqmError("Stopped.");
    await source.add(new EncodedPacket(frame, "key", i / rate, Math.min(1024, samples - i) / rate),
      i === 0 ? { decoderConfig } : undefined);
  }
  source.close();
}

async function runConversion(conversion: Conversion, onStage: (s: Stage) => void, stage: Stage, signal?: AbortSignal, silenceDuration?: number) {
  if (signal?.aborted) {
    await conversion.cancel();
    throw new OqmError("Stopped.");
  }
  const discarded = conversion.discardedTracks.filter((d) => d.track.type === "video" || d.track.type === "audio");
  if (!conversion.isValid || discarded.length) {
    const why = discarded.map((d) => `${d.track.type}: ${d.reason.replace(/_/g, " ")}`).join(", ");
    throw new CannotReencode(`This browser can't convert that file (${why}). Export an SDR H.264 MP4 with AAC audio, or use the desktop app.`);
  }
  const abort = () => void conversion.cancel().catch(() => {});
  signal?.addEventListener("abort", abort);
  conversion.onProgress = (p) => onStage({ ...stage, progress: p });
  try {
    if (silenceDuration !== undefined) {
      const output = conversion.output;
      const silence = new EncodedAudioPacketSource("aac");
      output.addAudioTrack(silence);
      try {
        await output.start();
        await Promise.all([conversion.execute(), writeSilence(silence, silenceDuration, signal)]);
        if (signal?.aborted) throw new OqmError("Stopped.");
        await output.finalize();
      } catch (error) {
        await Promise.allSettled([conversion.cancel(), output.cancel()]);
        throw error;
      }
    } else await conversion.execute();
    if (signal?.aborted) throw new OqmError("Stopped.");
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** Chrome's AAC encoder fails intermittently above ~160 kbps per channel (mono at 320 kbps errors out), so cap it. */
const audioBitrate = (kbps: number, channels: number) => Math.min(kbps, 160 * Math.max(1, Math.min(channels, 2))) * 1000;

// Windows can expose AAC at 192 kbps while rejecting both 320 and 256.
// Probe the actual target before Conversion.init discards the audio track.
let softwareAac: Promise<void> | undefined;
async function prepareAac(bitrate: number, numberOfChannels: number, onStage: (s: Stage) => void) {
  if (await canEncodeAudio("aac", { bitrate, numberOfChannels, sampleRate: 48000 })) return;
  onStage({ id: "encode", label: "Loading local AAC encoder", progress: null });
  softwareAac ??= import("@mediabunny/aac-encoder")
    .then(({ registerAacEncoder }) => { registerAacEncoder(); })
    .catch(() => {
      softwareAac = undefined;
      throw new OqmError("Local AAC support couldn't load. Check your connection and retry, or select 192 kbps.");
    });
  await softwareAac;
}

async function reencode(file: Blob, src: Probe, e: EncodeOptions, onStage: (s: Stage) => void, signal?: AbortSignal, stereo = false) {
  try {
    return await reencodeOnce(file, src, e, audioBitrate(e.audioKbps, stereo ? 2 : src.channels), onStage, signal, stereo);
  } catch (error) {
    // One retry at a safe audio bitrate if the browser's audio encoder gave up mid-way.
    if (signal?.aborted || error instanceof OqmError || !/encod/i.test(String(error)) || !src.hasAudio) throw error;
    return await reencodeOnce(file, src, e, 128_000 * (stereo ? 2 : Math.max(1, Math.min(src.channels, 2))), onStage, signal, stereo);
  }
}

async function reencodeOnce(file: Blob, src: Probe, e: EncodeOptions, audioBps: number, onStage: (s: Stage) => void, signal?: AbortSignal, stereo = false) {
  const stage: Stage = { id: "encode", label: "Re-encoding", progress: null };
  onStage(stage);
  if (src.hdr) throw new UnsupportedHdrReencode("HDR/wide-gamut video needs an SDR export for re-encoding. Export in SDR (Rec. 709) with H.264 video and AAC stereo audio.");
  if (typeof VideoEncoder === "undefined") {
    throw new CannotReencode("This browser can't encode video. Use a recent Chrome, Edge or Safari, or export H.264 with stereo AAC in your editor.");
  }
  const size = targetSize(src, e.size);
  const width = size.width ?? src.width;
  const height = size.height ?? src.height;
  const frameRate = targetFrameRate(src.fps, e.fps);
  const fps = frameRate ?? src.fps;
  const videoQuality = quality(e, width, height, fps);
  if (!(await canEncodeVideo(e.codec, { width, height, frameRate: fps, quality: videoQuality }))) {
    throw new CannotReencode(`This browser can't encode ${e.codec === "hevc" ? "H.265" : "H.264"} at ${width}x${height}, ${fps.toFixed(2)} fps with these settings. Try Max 1080p or a lower bitrate.`);
  }
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  try {
    await prepareInputDecoders(input, onStage, signal);
    if (src.hasAudio) await prepareAac(audioBps, stereo ? 2 : src.channels, onStage);
    onStage(stage);
    const conversion = await Conversion.init({
      input,
      output,
      tracks: "primary",
      showWarnings: false,
      video: {
        codec: e.codec,
        quality: videoQuality,
        ...size,
        fit: size.width ? "contain" : undefined,
        frameRate,
        // 0 = long GOP: the reference tool's 9999 frames, which is one keyframe for any TikTok-length clip.
        keyFrameInterval: e.keyframeSec > 0 ? e.keyframeSec : 9999 / fps,
        hardwareAcceleration: e.hardware,
        forceTranscode: true,
      },
      audio: { codec: "aac", bitrate: audioBps, sampleRate: 48000, ...(stereo ? { numberOfChannels: 2 } : {}), forceTranscode: true },
      // The desktop app strips metadata on export (-map_metadata -1).
      ...(stereo && !src.hasAudio ? { composable: true } : { tags: () => ({}) }),
    });
    await runConversion(conversion, onStage, stage, signal, stereo && !src.hasAudio ? src.duration : undefined);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer!], { type: "video/mp4" });
}

/** Stream-copy the primary video + audio into a clean MP4. Only used when the file isn't patchable as-is. */
async function remux(file: Blob, onStage: (s: Stage) => void, signal?: AbortSignal) {
  const stage: Stage = { id: "remux", label: "Repackaging", progress: null };
  onStage(stage);
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  try {
    const conversion = await Conversion.init({ input, output, tracks: "primary", copy: { mode: "forced" }, showWarnings: false });
    if (conversion.discardedTracks.some((d) => d.track.type === "video")) {
      throw new OqmError("This video's format can't be kept as-is in an MP4. Turn on re-encode in the options.");
    }
    await runConversion(conversion, onStage, stage, signal);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer!], { type: "video/mp4" });
}

/** Keep the encoded video; keep AAC-LC stereo audio too, and convert any other audio to it. No video decoder needed. */
async function keepVideo(file: Blob, audioKbps: number, onStage: (s: Stage) => void, signal?: AbortSignal, silenceDuration?: number) {
  const stage: Stage = { id: "keep-original", label: "Keeping your original video", progress: null };
  onStage(stage);
  const input = new Input({ source: videoSource(file), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    const ready = (await audio?.getCodecParameterString()) === "mp4a.40.2" && audio?.numberOfChannels === 2;
    if (audio && !ready) {
      if (!(await audio.canDecode())) throw new CannotReencode("This file has an audio track that can't be decoded. Export it with stereo AAC audio.");
      await prepareAac(audioBitrate(audioKbps, 2), 2, onStage);
      onStage(stage);
    }
    const conversion = await Conversion.init({
      input, output, tracks: "primary", showWarnings: false,
      ...(silenceDuration !== undefined ? { composable: true } : { tags: () => ({}) }),
      copy: { mode: "preferred", shiftTolerance: Infinity },
      video: { codec: video?.codec ?? undefined },
      audio: ready ? { codec: "aac" } : { codec: "aac", bitrate: audioBitrate(audioKbps, 2), sampleRate: 48000, numberOfChannels: 2, forceTranscode: true },
    });
    await runConversion(conversion, onStage, stage, signal, silenceDuration);
  } finally {
    input.dispose();
  }
  return new Blob([output.target.buffer!], { type: "video/mp4" });
}

/** QuickTime files describe audio in a way silent-tail can't read; repackaging them as MP4 fixes that. */
const isQuickTime = async (file: Blob) => new TextDecoder().decode(await file.slice(4, 12).arrayBuffer()) === "ftypqt  ";

async function audioTimeline(blob: Blob) {
  const input = new Input({ source: videoSource(blob), formats: ALL_FORMATS });
  try {
    const audio = await input.getPrimaryAudioTrack();
    const video = await input.getPrimaryVideoTrack();
    if (!audio || !video) throw new OqmError("Missing audio or video during timing repair.");
    const origin = await video.getFirstTimestamp();
    return {
      start: await audio.getFirstTimestamp() - origin,
      end: await audio.computeDuration() - origin,
      packets: (await audio.computePacketStats()).packetCount,
    };
  } finally {
    input.dispose();
  }
}

export async function convert(
  file: File,
  recipe: Recipe,
  onStage: (s: Stage) => void = () => {},
  signal?: AbortSignal,
  onSource: (codec: string) => void = () => {},
): Promise<ConvertResult> {
  if (signal?.aborted) throw new OqmError("Stopped.");
  onStage({ id: "read", label: "Reading your video", progress: null });
  let src: Probe;
  try {
    src = await probe(file);
  } catch (error) {
    if (signal?.aborted) throw new OqmError("Stopped.");
    // A single sequential read avoids seeking through a remote file provider. Bound peak memory.
    if (!(error instanceof UnreadableInput) || !file.size || file.size > 128 * 1024 ** 2) throw error;
    onStage({ id: "read", label: "Retrying with a local copy", progress: null });
    try {
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength !== file.size) throw error;
      file = new File([bytes], file.name, { type: file.type });
    } catch {
      throw error;
    }
    if (signal?.aborted) throw new OqmError("Stopped.");
    src = await probe(file);
  }
  if (signal?.aborted) throw new OqmError("Stopped.");

  onSource(src.videoCodec);
  const generatedSilence = recipe.method === "silent-tail" && !src.hasAudio;
  if (generatedSilence) {
    if (!Number.isFinite(src.duration) || src.duration <= 0 || src.duration > 24 * 3600 || !(await confirmVideoOnly(file))) {
      throw new OqmError("Couldn't confirm a video-only MOV or MP4 with valid timing. Export with stereo AAC audio.");
    }
    onStage({ id: "read", label: "Video only — adding a silent AAC track", progress: null });
  }
  const silenceDuration = generatedSilence ? src.duration : undefined;

  let base: Blob = file;
  let fallback: string | undefined;
  const alphaWarning = src.alpha
    ? "This ProRes format supports transparency. The encoded MP4 discards alpha. Check the background before posting."
    : undefined;
  const silent = recipe.method === "silent-tail";
  const needsAudio = silent && !src.audioReady && KEEPABLE.includes(src.videoCodec);
  if (silent && !recipe.encode.reencode && src.videoCodec === "prores") {
    throw new OqmError(src.hdr
      ? "HDR ProRes requires a colour-converted SDR export or an HDR HEVC MOV."
      : "Chrome can't play copied ProRes video. Turn on Re-encode before patching to create H.264 video.");
  }
  if (recipe.encode.reencode) {
    try {
      base = await reencode(file, src, recipe.encode, onStage, signal, silent);
    } catch (error) {
      // Codec support differs by browser, OS and GPU. Patching doesn't need it, so keep the video instead of stopping.
      const machine = error instanceof CannotReencode || (!(error instanceof OqmError) && /decod|encod|codec/i.test(String(error)));
      if (signal?.aborted || !silent) throw error;
      const hdr = error instanceof UnsupportedHdrReencode;
      // Prefer the original HDR sample description. QuickTime needs MP4 audio tables.
      const quickTime = await isQuickTime(file);
      if ((hdr && !quickTime && !needsAudio) || (machine && src.videoCodec === "av1")) {
        if (quickTime || !(await isPatchReady(file))) {
          if (hdr) throw error;
          throw new CannotReencode("This browser couldn't re-encode the AV1 video. Export an SDR H.264 MP4 with AAC stereo audio, or try Chrome or Edge.");
        }
      } else {
        if ((!hdr && !machine) || !KEEPABLE.includes(src.videoCodec)) throw error;
        try {
          base = await keepVideo(file, recipe.encode.audioKbps, onStage, signal, silenceDuration);
        } catch (cause) {
          if (!signal?.aborted && (hdr || cause instanceof OqmError)) throw cause;
          throw signal?.aborted ? new OqmError("Stopped.") : error;
        }
      }
      const e = recipe.encode, fps = targetFrameRate(src.fps, e.fps);
      const lost = [targetSize(src, e.size).width && "resolution", fps && Math.abs(fps - src.fps) > 0.01 && "frame rate"].filter(Boolean).join(" and ");
      const reason = hdr ? "Browser re-encoding requires an SDR source." : "This device couldn't re-encode your video.";
      fallback = `${reason} OQM kept your original video and patched it.${lost ? ` Your ${lost} setting wasn't applied.` : ""}`;
    }
  } else if (silent && (generatedSilence || needsAudio || await isQuickTime(file))) base = await keepVideo(file, recipe.encode.audioKbps, onStage, signal, silenceDuration);
  else if (!(await isPatchReady(file))) base = await remux(file, onStage, signal);
  if (signal?.aborted) throw new OqmError("Stopped.");

  onStage({ id: "patch", label: "Applying the patch", progress: null });
  let result;
  try {
    result = silent ? await silentTail(base, src.hdr && base !== file ? file : undefined) : await patchVideo(base, recipe.patch);
  } catch (error) {
    // Rebuild the sample tables once, without relaxing silent-tail's timing checks.
    if (!silent || base !== file || signal?.aborted || !(error instanceof OqmError)
      || !/^Silent-tail: (?:.*audio timing|.*audio duration|.*edit list|unsupported priming trim)/i.test(error.message)) throw error;
    try {
      const rebuilt = await remux(file, onStage, signal);
      if (signal?.aborted) throw new OqmError("Stopped.");
      const info = await probe(rebuilt);
      if (info.packets !== src.packets || info.width !== src.width || info.height !== src.height
        || info.codec !== src.codec || info.hdr !== src.hdr || !info.hasAudio
        || Math.abs(info.duration - src.duration) > 1 / (src.fps || 30)) throw error;
      const originalAudio = await audioTimeline(file);
      const rebuiltAudio = await audioTimeline(rebuilt);
      if (originalAudio.packets !== rebuiltAudio.packets
        || Math.abs(originalAudio.start - rebuiltAudio.start) > 0.001
        || Math.abs(originalAudio.end - rebuiltAudio.end) > 0.001) throw error;
      if (signal?.aborted) throw new OqmError("Stopped.");
      onStage({ id: "patch", label: "Retrying with rebuilt audio timing", progress: null });
      result = await silentTail(rebuilt, src.hdr ? file : undefined);
      result.notes.push("OQM rebuilt the MP4 timing tables. Check audio sync before posting.");
      base = rebuilt;
    } catch {
      if (signal?.aborted) throw new OqmError("Stopped.");
      onStage({ id: "patch", label: "Checking audio timing", progress: null });
      throw error;
    }
  }
  if (signal?.aborted) throw new OqmError("Stopped.");

  onStage({ id: "verify", label: "Checking the result", progress: null });
  const before = base === file ? src : await probe(base);
  const after = await probe(result.blob);
  if (src.hdr && base !== file) {
    const fields = ["primaries", "transfer", "matrix", "fullRange"] as const;
    if (!after.hdr || after.codec !== src.codec || after.packets !== src.packets ||
      fields.some(key => src.color[key] != null && src.color[key] !== after.color[key])) {
      throw new OqmError("OQM couldn't preserve the original HDR video and colour information. Export a colour-converted SDR master.");
    }
  }
  if (signal?.aborted) throw new OqmError("Stopped.");
  const frame = before.fps ? 1 / before.fps : 0.05;
  const checks: Check[] = [
    ...result.checks,
    { name: "Video dimensions unchanged by patch", ok: after.width === before.width && after.height === before.height, detail: `${before.width}x${before.height} -> ${after.width}x${after.height}` },
    { name: "Video frame rate unchanged by patch", ok: Math.abs(after.fps - before.fps) < 0.01, detail: `${before.fps.toFixed(3)} -> ${after.fps.toFixed(3)} fps` },
    { name: "Same number of video packets", ok: after.packets === before.packets, detail: `${before.packets} -> ${after.packets}` },
    {
      name: "Video duration within 1 frame",
      ok: Math.abs(after.duration - before.duration) <= frame + 1e-3,
      detail: `${before.duration.toFixed(3)}s -> ${after.duration.toFixed(3)}s`,
    },
  ];
  if (recipe.method !== "silent-tail" && recipe.patch.enabled.includes("decoy-audio") && !before.hasAudio) {
    checks.push({ name: "Decoy audio track", ok: false, warn: true, detail: "skipped: the video has no audio" });
  }
  if (generatedSilence) {
    if (!before.audioReady || !after.audioReady) throw new OqmError("Could not verify the generated silent AAC track.");
    checks.push({ name: "Silent audio generated", ok: true, detail: "Video-only source, added 48 kHz stereo AAC silence." });
  } else checks.push({ name: "Audio track preserved", ok: after.hasAudio === before.hasAudio, detail: before.hasAudio ? "audio present" : "source has no audio" });
  return {
    ...result,
    fallback,
    alphaWarning,
    generatedSilence,
    checks,
    info: {
      width: after.width,
      height: after.height,
      fps: after.fps,
      codec: after.codec,
      mbps: after.mbps,
      duration: after.duration,
      reencoded: recipe.encode.reencode && !fallback,
    },
  };
}

export { OqmError };
