/**
 * Book parser — 章節切分、檔案類型判斷、大小上限、朗讀時間估算、slugify、HTML 清理。
 *
 * 移植自 ebook-to-audiobook `src/lib/engine/parser.ts`（commit 75c3a31），SPEC §12.1 #1 / GOAL AC-002。
 * 函式本體未改動；有聲書路徑【不】套用 /api/extract-text 的 5,000 字截斷。
 *
 * Pure functions are exported so they can be unit-tested with synthetic inputs.
 */

import type { Chapter, ParsedBook } from './types'
import { MAX_FILE_BYTES } from './types'

// ───────────────────────────────────────────────────────────────────────────
// Public helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * Splits a block of plain text into chapters using common heading markers.
 * Used after EPUB/PDF extraction strips HTML to give a uniform interface.
 */
const CJK_HEADING = /^第[一二三四五六七八九十百千零〇\d０-９]+(?:章|回|节|節)/
const EN_HEADING = /^chapter\s+(?:\d+|[ivxlc]+)(?=[\s:：.．\-—]|$)/i
/** 章標題後可接的分隔字元（含全形標點）。 */
const HEADING_SEPARATOR = /^[\s:：.．、,，\-—　]/
/** 「第N章」後直接接標題文字（例：第1章風起）時，整行最多這麼長才視為標題，避免把以「第三回合…」開頭的內文當成章名。 */
const MAX_UNSEPARATED_HEADING_CHARS = 30

/**
 * 是否為章節標題行：
 *   - 第N章／第N回／第N節（N 可為中文數字、半形或全形數字），後面接空白、全形或半形冒號、頓號等分隔，
 *     或直接接短標題（整行 ≤ 30 字）。
 *   - Chapter N／Chapter IV（不分大小寫），後面接空白、冒號、句點或行尾。
 * \b 在中日韓字元旁無效，所以不用 \b。
 */
export function isChapterHeading(line: string): boolean {
  const trimmed = line.trim()
  if (EN_HEADING.test(trimmed)) return true
  const m = CJK_HEADING.exec(trimmed)
  if (!m) return false
  const rest = trimmed.slice(m[0].length)
  return rest === '' || HEADING_SEPARATOR.test(rest) || Array.from(trimmed).length <= MAX_UNSEPARATED_HEADING_CHARS
}

export function parsePlainText(text: string, _bookTitle: string): Chapter[] {
  const cleaned = sanitizeChapterText(text)
  if (!cleaned) return []

  // Recognised heading patterns: see isChapterHeading()
  const lines = cleaned.split(/\n+/)
  const chapters: Chapter[] = []
  let buffer: string[] = []
  let currentTitle = 'Chapter 1'

  const flush = () => {
    const body = buffer.join(' ').replace(/\s+/g, ' ').trim()
    if (body.length === 0) return
    chapters.push({
      number: chapters.length + 1,
      title: currentTitle,
      text: body,
      charCount: body.length,
    })
    buffer = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (isChapterHeading(line)) {
      flush()
      currentTitle = line
    } else {
      buffer.push(line)
    }
  }
  flush()

  if (chapters.length === 0) {
    // No headings found — single-chapter fallback.
    return [
      {
        number: 1,
        title: 'Chapter 1',
        text: cleaned,
        charCount: cleaned.length,
      },
    ]
  }
  return chapters
}

/**
 * Parse a TXT buffer (UTF-8 text) into a one-chapter ParsedBook.
 */
export function parseTxt(buffer: Buffer): ParsedBook {
  const text = buffer.toString('utf-8').trim()
  const chapters = parsePlainText(text, 'Untitled')
  const warnings: string[] = []
  if (chapters.length === 0 || chapters[0].charCount === 0) {
    warnings.push('File appears to be empty or contains only whitespace.')
  }
  return {
    title: 'Untitled',
    author: null,
    fileType: 'txt',
    totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
    chapters,
    warnings,
    needsOcr: false,
  }
}

/**
 * Validate the size of an uploaded file (SPEC FR-001: max 50MB).
 */
export function validateBookSize(bytes: number): void {
  if (bytes <= 0) throw new Error('File is empty.')
  if (bytes > MAX_FILE_BYTES) {
    throw new Error(
      `File exceeds 50MB limit (got ${(bytes / 1024 / 1024).toFixed(1)}MB). Please compress first.`
    )
  }
}

/**
 * Sanitize extracted text by stripping HTML tags, scripts, and excess whitespace.
 */
export function sanitizeChapterText(input: string): string {
  if (!input) return ''
  return input
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim()
}

/**
 * Convert a free-form title to a URL-safe slug for filenames.
 */
export function slugify(input: string): string {
  const trimmed = (input || '').trim()
  if (!trimmed) return 'untitled'
  // Lowercase ASCII, replace unsafe chars with '-'
  const lowered = trimmed.toLowerCase()
  const ascii = lowered
    .replace(/[^\w\s\-\u4e00-\u9fff\u3040-\u30ff]/g, '-')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return ascii || 'untitled'
}

/**
 * Detect file type from magic bytes + filename.
 */
export function detectFileType(
  buffer: Buffer,
  filename: string
): 'epub' | 'pdf' | 'txt' {
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    return 'epub'
  }
  const head = buffer.slice(0, 5).toString('ascii')
  if (head.startsWith('%PDF-')) return 'pdf'
  const lower = filename.toLowerCase()
  if (lower.endsWith('.txt')) return 'txt'
  if (lower.endsWith('.epub')) {
    // Looks like an EPUB by extension but signature is wrong.
    if (buffer.length === 0) throw new Error('Unsupported file: empty buffer')
    throw new Error('Unsupported file: EPUB signature missing or corrupt')
  }
  if (lower.endsWith('.pdf')) throw new Error('Unsupported file: PDF signature missing')
  throw new Error(`Unsupported file type: ${filename}`)
}

/**
 * Estimate audio duration in seconds for a chunk of text.
 * TTS Chinese is roughly 2.5 chars/second (slow narration).
 */
export function estimateReadingTimeSeconds(text: string): number {
  const cjkChars = (text.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length
  const asciiChars = text.length - cjkChars
  // CJK ~ 2.5 chars/sec; English ~ 14 chars/sec.
  return Math.ceil(cjkChars / 2.5 + asciiChars / 14)
}

export function totalCharCount(chapters: Chapter[]): number {
  return chapters.reduce((sum, c) => sum + c.charCount, 0)
}
