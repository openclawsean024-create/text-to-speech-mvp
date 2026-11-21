/**
 * Subtitle generators — SRT and WebVTT，依合成片段的實際時序產生（FR-009）。
 *
 * 移植自 ebook-to-audiobook `src/lib/engine/subtitles.ts`（commit 75c3a31），SPEC §12.1 #4 / GOAL AC-004。
 * 函式本體未改動。主 repo 的 `lib/post-process.js` 也有 toSrt／toVtt，但那是 Whisper 逐字稿
 * （秒為單位、無朗讀者）用的格式函式，用途不同，兩者並存。
 */

import type { ChapterMarker } from './audio'

export interface SubtitleCue {
  index: number
  startMs: number
  endMs: number
  /** Speaker label, e.g. "Narrator" or "小瑜". */
  speaker: string
  /** Cue text. */
  text: string
}

function fmtSrtTime(ms: number): string {
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const t = ms % 1000
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(t, 3)}`
}

function fmtVttTime(ms: number): string {
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const t = ms % 1000
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(t, 3)}`
}

/**
 * Build per-segment cues from chapter markers + per-segment text.
 */
export function buildCues(
  markers: ChapterMarker[],
  segmentTexts: string[]
): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i]
    const text = segmentTexts[i] ?? ''
    cues.push({
      index: i + 1,
      startMs: m.startMs,
      endMs: m.endMs,
      speaker: m.label,
      text,
    })
  }
  return cues
}

/**
 * SRT (SubRip) subtitle format.
 */
export function buildSrt(cues: SubtitleCue[]): string {
  return cues
    .map(
      (c) =>
        `${c.index}\n${fmtSrtTime(c.startMs)} --> ${fmtSrtTime(c.endMs)}\n${c.speaker}: ${c.text}\n`
    )
    .join('\n')
}

/** WebVTT cue 內的 &、<、> 必須跳脫，否則播放器會當成標籤或解析失敗。 */
function escapeVtt(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * WebVTT subtitle format.
 */
export function buildVtt(cues: SubtitleCue[]): string {
  const header = 'WEBVTT\n\n'
  const body = cues
    .map(
      (c) =>
        `${c.index}\n${fmtVttTime(c.startMs)} --> ${fmtVttTime(c.endMs)}\n<v ${escapeVtt(c.speaker)}>${escapeVtt(c.text)}</v>\n`
    )
    .join('\n')
  return header + body
}
