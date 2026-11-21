/**
 * 2026-11-22 審查後的正確性修正回歸測試（子代理正確性審查 findings）。
 * 測試內容皆為自編短文。
 */
import { describe, it, expect } from 'vitest'
import { isChapterHeading, parsePlainText } from '@/lib/audiobook/parser'
import { splitIntoSegments } from '@/lib/audiobook/pipeline'
import { buildVtt, buildSrt } from '@/lib/audiobook/subtitles'
import { parseEpub } from '@/lib/audiobook/epub-reader'
import { makeZip } from '../helpers/zip'

describe('AC-002 章節標題辨識（含全形標點）', () => {
  it('AC-002 常見中文與英文章節標題格式都能辨識', () => {
    for (const h of ['第一章', '第一章：開始', '第一章 開始', '第1章風起', '第１２章、尾聲', '第三回：比試', 'Chapter 1', 'Chapter 1. Intro', 'CHAPTER IV: The End', 'chapter 2 — Night']) {
      expect(isChapterHeading(h), h).toBe(true)
    }
  })

  it('AC-002 以「第三回合」之類開頭的長內文不被當成章名', () => {
    expect(isChapterHeading('第三回合比賽開始了，兩隊選手都很緊張，觀眾也屏息等待著裁判鳴笛的那一刻。')).toBe(false)
    expect(isChapterHeading('Chapters are optional in this book')).toBe(false)
    expect(isChapterHeading('今天是第一章的練習')).toBe(false)
  })

  it('AC-002 全形冒號標題的書正確切成多章', () => {
    const chapters = parsePlainText('第一章：早晨\n雞叫了。\n第二章：中午\n太陽很大。\n第三章：夜晚\n月亮出來了。', '自編小書')
    expect(chapters.map((c) => c.title)).toEqual(['第一章：早晨', '第二章：中午', '第三章：夜晚'])
    expect(chapters.map((c) => c.text)).toEqual(['雞叫了。', '太陽很大。', '月亮出來了。'])
  })
})

describe('AC-004 合成片段切分（英文）', () => {
  it('AC-004 英文句點後接空白時切句，合併時保留空白（不會變成 "Hi!There"）', () => {
    expect(splitIntoSegments('Hi! There. How are you?', 8)).toEqual(['Hi!', 'There.', 'How are', 'you?'])
    expect(splitIntoSegments('Hi! There.', 120)).toEqual(['Hi! There.'])
    // 中文仍直接相接
    expect(splitIntoSegments('早安。午安。', 120)).toEqual(['早安。午安。'])
    // 小數點不切
    expect(splitIntoSegments('Pi is 3.14 today.', 120)).toEqual(['Pi is 3.14 today.'])
  })

  it('AC-004 沒有標點的長英文句子在空白處切開，不切斷單字', () => {
    const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima'
    const segments = splitIntoSegments(words, 20)
    for (const seg of segments) {
      expect(seg.length).toBeLessThanOrEqual(20)
      for (const w of seg.split(' ')) expect(words.split(' ')).toContain(w)
    }
    expect(segments.join(' ')).toBe(words)
  })
})

describe('AC-004 字幕內容跳脫', () => {
  it('AC-004 VTT cue 內的 & < > 被跳脫；SRT 保留原文', () => {
    const cues = [{ index: 1, startMs: 0, endMs: 1000, speaker: 'Narrator', text: 'a < b & c > d' }]
    const vtt = buildVtt(cues)
    expect(vtt).toContain('<v Narrator>a &lt; b &amp; c &gt; d</v>')
    expect(vtt).not.toContain('a < b')
    expect(buildSrt(cues)).toContain('Narrator: a < b & c > d')
  })
})

describe('AC-002 EPUB：<title> 與書名相同時不當章名', () => {
  it('AC-002 沒有 h1–h3 的頁面不會把書名當章名', () => {
    const page = (title: string, body: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><p>${body}</p></body></html>`
    const epub = makeZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      {
        name: 'META-INF/container.xml',
        content: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      },
      {
        name: 'content.opf',
        content: `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>自編示範書</dc:title></metadata>
<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      },
      { name: 'a.xhtml', content: page('自編示範書', '這是第一頁的內容。') },
      { name: 'b.xhtml', content: page('自編示範書', '這是第二頁的內容。') },
    ])
    const book = parseEpub(epub)
    expect(book.title).toBe('自編示範書')
    for (const ch of book.chapters) expect(ch.title).not.toBe('自編示範書')
    expect(book.chapters.map((c) => c.text).join('')).not.toContain('自編示範書')
  })
})
