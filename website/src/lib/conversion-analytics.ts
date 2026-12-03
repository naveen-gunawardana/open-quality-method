import type { ConvertResult, Recipe, StageId } from "./oqm/pipeline";

const EVENTS = ["started", "succeeded", "check_failed", "failed", "cancelled", "downloaded"] as const;
export type AnalyticsEvent = typeof EVENTS[number];
const SOURCE_CODECS = ["avc", "hevc", "vp9", "vp8", "av1", "prores", "unknown"];
const PRESETS = ["silent-tail", "current", "1080p", "4k", "noreencode", "longgop", "videodecoy", "minimal", "control", "clean", "custom"];
const PATCHES = ["faststart", "strip-free", "zero-times", "mvhd-unknown-duration", "video-elst-plus-one", "decoy-audio", "decoy-video", "clean-metadata", "trailing-pad"];
const FAILURES = ["decode", "encode", "hdr", "input", "silent-tail", "other"];
const FAILURE_STAGES = ["start", "read", "decode", "encode", "remux", "keep-original", "patch", "verify", "output"] as const satisfies readonly StageId[];
const FAILURE_REASONS = ["missing-audio", "missing-video", "unreadable-input", "prores-unavailable", "unsupported-hdr",
  "unsupported-mp4-layout", "unsupported-aac", "unsupported-audio-timing", "validation-failed", "other"] as const;
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const choice = (v: unknown, options: readonly unknown[]) => options.includes(v) ? v : undefined;
const number = (v: unknown, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
const boolean = (v: unknown) => typeof v === "boolean" ? v : undefined;

const CAMPAIGN_VALUES = {
  source: ["reddit", "github", "guide", "editor-community"],
  medium: ["community", "organic", "referral"],
  campaign: ["editor_launch"],
  content: ["settings-guide", "blurry-guide", "fps-guide", "browser-guide", "measurement-guide", "aftereffects", "videoediting", "tiktokhelp", "mov-guide", "quality-guide", "silent-tail-guide", "github-readme", "launch-post", "resource-reply"],
};

export function sanitizeAttribution(value: unknown) {
  const v = object(value);
  const clean = Object.fromEntries(Object.entries(CAMPAIGN_VALUES)
    .flatMap(([key, options]) => options.includes(v[key] as string) ? [[key, v[key]]] : []));
  return Object.keys(clean).length ? clean : undefined;
}

function currentAttribution() {
  try {
    const query = new URLSearchParams(window.location.search);
    return sanitizeAttribution(Object.fromEntries(Object.keys(CAMPAIGN_VALUES).map(key => [key, query.get(`utm_${key}`)])));
  } catch { return undefined; }
}

// Carry only the existing public campaign tags across the new page boundary.
export function patcherDestination() {
  const attribution = currentAttribution();
  const query = new URLSearchParams(Object.entries(attribution ?? {}).map(([key, value]) => [`utm_${key}`, String(value)]));
  return `/convert${query.size ? `?${query}` : ""}`;
}

function encodeSettings(value: unknown) {
  const e = object(value);
  return {
    reencode: boolean(e.reencode), codec: choice(e.codec, ["avc", "hevc"]),
    rate: choice(e.rate, ["quantizer", "bitrate", "very-high", "high"]),
    quantizer: number(e.quantizer, 63), mbps: number(e.mbps, 1000),
    size: choice(e.size, ["original", "short-720", "short-1080", "short-1440", "short-2160"]),
    fps: e.fps === null ? null : e.fps === "source-max-60" ? e.fps : number(e.fps, 240),
    keyframeSec: number(e.keyframeSec, 10000), audioKbps: number(e.audioKbps, 1536),
    hardware: choice(e.hardware, ["no-preference", "prefer-hardware", "prefer-software"]),
  };
}

/** Rebuild every nested object: filenames, raw errors, IPs and arbitrary extra fields never enter storage. */
export function sanitizeAnalytics(value: unknown) {
  const v = object(value), r = object(v.settings), p = object(r.patch), source = object(v.source), result = object(v.result);
  if (typeof v.run_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v.run_id) || !choice(v.event, EVENTS)) return null;
  const diagnostic = object(r.failure);
  const stage = choice(diagnostic.stage, FAILURE_STAGES);
  const reason = choice(diagnostic.reason, FAILURE_REASONS);
  const failure = (v.event === "failed" || v.event === "check_failed" || v.event === "cancelled") && stage
    ? { stage, ...(v.event !== "cancelled" && reason ? { reason } : {}) } : undefined;
  return {
    run_id: v.run_id, event: v.event as AnalyticsEvent,
    mode: choice(v.mode, ["single", "ab"]) ?? "single", preset: choice(v.preset, PRESETS) ?? "custom",
    settings: { ...(sanitizeHeadlineAssignment(v.headline ?? r.headline) ? { headline: sanitizeHeadlineAssignment(v.headline ?? r.headline) } : {}), method: r.method === "silent-tail" ? "silent-tail" : "legacy", encode: encodeSettings(r.encode),
      ...(sanitizeAttribution(v.attribution ?? r.attribution) ? { attribution: sanitizeAttribution(v.attribution ?? r.attribution) } : {}),
      ...(failure ? { failure } : {}),
      patch: { enabled: Array.isArray(p.enabled) ? [...new Set(p.enabled.filter(x => PATCHES.includes(x)))].slice(0, 9) : [],
        inflate: number(p.inflate, 1000), dummySize: p.dummySize === null ? null : number(p.dummySize, 100000), trailingBytes: number(p.trailingBytes, 100000000) },
      ...((v.shared_encode ?? r.shared_encode) ? { shared_encode: encodeSettings(v.shared_encode ?? r.shared_encode) } : {}) },
    source: { container: choice(source.container, ["mp4", "mov", "m4v", "webm", "mkv", "avi"]) ?? "other", size_mb: number(source.size_mb, 200000), codec: choice(source.codec, SOURCE_CODECS) },
    result: v.result ? { width: number(result.width, 32768), height: number(result.height, 32768), fps: number(result.fps, 1000),
      mbps: number(result.mbps, 10000), duration: number(result.duration, 604800), size_mb: number(result.size_mb, 200000),
      codec: choice(result.codec, ["avc", "hevc", "vp9", "av1", "other"]), warnings: number(result.warnings, 1000), failed_checks: number(result.failed_checks, 1000), ...(result.fallback === true ? { fallback: true } : {}) } : null,
    elapsed_ms: number(v.elapsed_ms, 604800000) ?? null,
    failure_category: choice(v.failure_category, FAILURES) ?? null,
  };
}

export function failureCategory(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/HDR|wide.gamut/i.test(message)) return "hdr";
  if (/decod/i.test(message)) return "decode";
  if (/encod/i.test(message)) return "encode";
  if (/AAC.LC|stereo|silent.tail/i.test(message)) return "silent-tail";
  if (/read|invalid|no video|MP4 or MOV/i.test(message)) return "input";
  return "other";
}

function failureReason(error: unknown): typeof FAILURE_REASONS[number] {
  const message = error instanceof Error ? error.message : "";
  if (/^This video has no audio track/i.test(message)) return "missing-audio";
  if (/^No video track found/i.test(message)) return "missing-video";
  if (/^This file couldn't be read as a video/i.test(message)) return "unreadable-input";
  if (/^ProRes support couldn't load/i.test(message)) return "prores-unavailable";
  if (/^HDR\/wide-gamut/i.test(message)) return "unsupported-hdr";
  if (/^Silent-tail: (?:unsupported file layout|unsupported movie index|unsupported or malformed MP4)/i.test(message)) return "unsupported-mp4-layout";
  if (/^Silent-tail: (?:audio must be|unsupported AAC|invalid AAC|missing AAC|truncated AAC|unsupported audio sample descriptions)/i.test(message)) return "unsupported-aac";
  if (/^Silent-tail: (?:.*audio timing|.*audio duration|.*edit list|unsupported priming trim)/i.test(message)) return "unsupported-audio-timing";
  return "other";
}

export function clientEnvironment(ua: string) {
  return { browser: /Edg\//.test(ua) ? "edge" : /Firefox\//.test(ua) ? "firefox" : /Chrome\//.test(ua) ? "chrome" : /Safari\//.test(ua) ? "safari" : "other",
    os: /Android/.test(ua) ? "android" : /iPhone|iPad/.test(ua) ? "ios" : /Windows/.test(ua) ? "windows" : /Macintosh/.test(ua) ? "macos" : /Linux/.test(ua) ? "linux" : "other" };
}

export function analyticsRunId() {
  try { return crypto.randomUUID(); } catch { return ""; }
}

type TrackedRun = { analyticsId: string; file: File; recipe: Recipe; comparisonEncode?: Recipe["encode"]; result?: ConvertResult; sourceCodec?: string };
export function trackConversion(run: TrackedRun, event: AnalyticsEvent, preset: string, elapsed?: number,
  failure?: { stage: StageId; error?: unknown }) {
  // Analytics is best effort and cannot block patching, counting or downloading.
  try {
    const info = run.result?.info;
    const error = failure?.error;
    const retry = event === "failed" || event === "check_failed";
    const payload = sanitizeAnalytics({ run_id: run.analyticsId, event, mode: run.comparisonEncode ? "ab" : "single", preset,
      settings: { ...run.recipe, failure: failure && { stage: failure.stage,
        reason: event === "check_failed" ? "validation-failed" : failureReason(error) } }, headline: exposedHeadline(), shared_encode: run.comparisonEncode, attribution: currentAttribution(),
      source: { container: run.file.name.split(".").pop()?.toLowerCase(), size_mb: Math.round(run.file.size / 1048576 * 10) / 10, codec: run.sourceCodec },
      result: info ? { ...info, codec: /^(avc|h264)/i.test(info.codec) ? "avc" : /^(hev|hvc|h265)/i.test(info.codec) ? "hevc" : /^(vp09|vp9)/i.test(info.codec) ? "vp9" : /^(av01|av1)/i.test(info.codec) ? "av1" : "other",
        fallback: !!run.result!.fallback, size_mb: Math.round(run.result!.blob.size / 1048576 * 10) / 10,
        warnings: run.result!.checks.filter(c => !c.ok && c.warn).length, failed_checks: run.result!.checks.filter(c => !c.ok && !c.warn).length } : undefined,
      elapsed_ms: elapsed == null ? undefined : Math.round(elapsed), failure_category: error ? failureCategory(error) : undefined });
    if (!payload) return;
    const body = JSON.stringify(payload);
    const send = () => fetch("/api/analytics", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true });
    // The server deduplicates by run and event, including when a response is lost after saving.
    void send().then(response => {
      if (retry && response.status >= 500) return send();
    }, () => {
      if (retry) return send();
    }).catch(() => {});
  } catch {}
}


// Keep the original variant IDs for attribution and historical reporting.
export const HEADLINE_EXPERIMENT = "hero-headline-v1";
export const HEADLINE_VARIANTS = [
  ["Stop TikTok from", "compressing your video."],
  ["The first free 4K", "TikTok upload method."],
  ["Your 4K video.", "Ready for TikTok."],
  ["Upload to TikTok.", "Keep it in 4K."],
  ["Better TikTok quality.", "Zero upload fees."],
  ["4K TikTok uploads.", "A free method."],
  ["Stop blurry uploads.", "Start with OQM."],
  ["Your edits deserve", "better TikTok quality."],
  ["1080p. 4K. 60 fps.", "One free upload method."],
  ["A free upload method.", "Built for TikTok editors."],
] as const;
export const ACTIVE_HEADLINE_VARIANTS: readonly number[] = [0, 4, 5, 7];
const HEADLINE_KEY = HEADLINE_EXPERIMENT;
const EXPOSURE_KEY = `${HEADLINE_KEY}-exposed`;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export type HeadlineAssignment = { experiment: typeof HEADLINE_EXPERIMENT; visitor: string; variant: number };
export function sanitizeHeadlineAssignment(value: unknown): HeadlineAssignment | undefined {
  const v = object(value);
  if (v.experiment !== HEADLINE_EXPERIMENT || typeof v.visitor !== "string" || !UUID.test(v.visitor) ||
    typeof v.variant !== "number" || !Number.isInteger(v.variant) || v.variant < 0 || v.variant >= HEADLINE_VARIANTS.length) return undefined;
  return { experiment: HEADLINE_EXPERIMENT, visitor: v.visitor, variant: v.variant };
}
export function headlineAssignment(): HeadlineAssignment | undefined {
  try {
    const stored = sanitizeHeadlineAssignment(JSON.parse(localStorage.getItem(HEADLINE_KEY) ?? "null"));
    if (stored && ACTIVE_HEADLINE_VARIANTS.includes(stored.variant)) return stored;
    // Four arms divide the 32-bit range evenly. A fresh ID preserves any prior exposure.
    const [random] = crypto.getRandomValues(new Uint32Array(1));
    const variant = ACTIVE_HEADLINE_VARIANTS[random % ACTIVE_HEADLINE_VARIANTS.length];
    const value: HeadlineAssignment = { experiment: HEADLINE_EXPERIMENT, visitor: crypto.randomUUID(), variant };
    localStorage.setItem(HEADLINE_KEY, JSON.stringify(value));
    return value;
  } catch { return undefined; } // Storage disabled: control headline, excluded from the experiment.
}
let visibleHeadline: HeadlineAssignment | undefined;
export function exposedHeadline(): HeadlineAssignment | undefined {
  try { return visibleHeadline ?? sanitizeHeadlineAssignment(JSON.parse(localStorage.getItem(EXPOSURE_KEY) ?? "null")); }
  catch { return undefined; }
}
export async function trackHeadlineExposure(assignment: HeadlineAssignment) {
  visibleHeadline = assignment; // Attribute fast starts while the exposure request is still in flight.
  try {
    const previous = sanitizeHeadlineAssignment(JSON.parse(localStorage.getItem(EXPOSURE_KEY) ?? "null"));
    if (previous?.visitor === assignment.visitor && previous.variant === assignment.variant) return;
    const response = await fetch("/api/experiments/headline", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(assignment), keepalive: true });
    if (response.ok) localStorage.setItem(EXPOSURE_KEY, JSON.stringify(assignment));
  } catch {} // Never block the site; another visible visit can retry.
}
