import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import en from '../src/i18n/locales/en.ts'
import zh from '../src/i18n/locales/zh-Hant.ts'
import ja from '../src/i18n/locales/ja.ts'
import { galleryConfig } from '../src/gallery/config.ts'

function catalogEntries(catalog, prefix = '') {
  return Object.entries(catalog).flatMap(([key, value]) => {
    const path = prefix ? prefix + '.' + key : key
    return typeof value === 'string' ? [[path, value]] : catalogEntries(value, path)
  }).sort(([a], [b]) => a.localeCompare(b))
}

test('English, Traditional Chinese and Japanese have identical nonempty keys and placeholder sets', () => {
  assert.equal(galleryConfig.defaultLocale, 'en')
  const reference = catalogEntries(en)
  assert.ok(reference.length > 120)
  const placeholders = (text) => [...text.matchAll(/\{(\d+)\}/g)].map((x) => x[1]).sort()
  for (const catalog of [zh, ja]) {
    const entries = catalogEntries(catalog)
    assert.deepEqual(entries.map(([key]) => key), reference.map(([key]) => key))
    for (const [index, [key, text]] of entries.entries()) {
      assert.ok(text.trim(), key)
      assert.deepEqual(placeholders(text), placeholders(reference[index][1]), key)
    }
  }
})

test('application source keeps CJK UI text in the locale catalogs except native language names', () => {
  const dir = new URL('../src/', import.meta.url)
  const files = readdirSync(dir, { recursive: true }).map((name) => name.split(String.fromCharCode(92)).join('/'))
  for (const file of files) {
    if (!/\.tsx?$/u.test(file) || file.startsWith('i18n/locales/')) continue
    let source = readFileSync(new URL(file, dir), 'utf8')
    if (file === 'App.tsx') source = source.replace('繁體中文','').replace('日本語','')
    assert.equal(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(source), false, file)
  }
})
