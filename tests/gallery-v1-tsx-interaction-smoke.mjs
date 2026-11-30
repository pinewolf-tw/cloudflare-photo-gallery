import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { installReactDomTestEnvironment } from './support/reactDomHarness.mjs'
import './support/staticAssetLoader.mjs'

const photoId = (n) => `photo_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

async function mount(t, Component, fetch) {
  const harness = installReactDomTestEnvironment({ fetch })
  const rtl = await import('@testing-library/react')
  const { I18nProvider } = await import('../src/i18n/index.tsx')
  const result = rtl.render(React.createElement(I18nProvider, {initialLocale: 'zh-Hant'}, React.createElement(Component)))
  t.after(() => { rtl.cleanup(); harness.restore() })
  return { ...result, fire: rtl.fireEvent, within: rtl.within }
}

test('default album, cover, location mode and Lightbox continue in scope at a page boundary', async (t) => {
  const requests = []
  const date = '2026-11-28'
  const stadium = 'Studio'
  const cursor = 'next-in-album'
  const photo = (n) => ({ photoId: photoId(n), takenDate: date, stadium, description: null,
    photographerName: `Photographer ${n}`, publishedAt: `${date}T00:00:00.000Z`, activeVersion: 2 })
  const { Gallery } = await import('../src/pages/Gallery.tsx')
  const { MemoryRouter } = await import('react-router')
  const { I18nProvider } = await import('../src/i18n/index.tsx')
  const page = () => React.createElement(MemoryRouter, null, React.createElement(I18nProvider, {initialLocale: 'zh-Hant'},
    React.createElement(Gallery)))
  const ui = await mount(t, page, async (url) => {
    const q = Object.fromEntries(new URL(url, 'https://preview.test').searchParams)
    requests.push(q)
    if (q.view === 'albums') return Response.json({ albums: [{ takenDate: date, stadium,
      count: 61, coverPhotoId: photoId(1), coverVersion: 2 }], nextCursor: null })
    if (q.view === 'locations') return Response.json({ locations: [{ stadium: null }, { stadium }], nextCursor: null })
    if (q.cursor === cursor) return Response.json({ photos: [photo(3)], nextCursor: null })
    return Response.json({ photos: [photo(1), photo(2)], nextCursor: q.takenDate ? cursor : null })
  })
  const uploadLink = () => ui.getByRole('link', { name: '上傳照片' }).getAttribute('href')
  assert.equal(uploadLink(), '/gallery/submit/')
  const album = await ui.findByRole('button', { name: /Studio · 61 張/ })
  assert.equal(album.querySelector('img').getAttribute('src'), `/gallery-media/${photoId(1)}/2/thumbnail`)
  assert.equal(ui.getByRole('button', { name: '相簿' }).getAttribute('aria-pressed'), 'true')
  ui.fire.click(album)
  ui.fire.click(await ui.findByRole('button', { name: '開啟 Photographer 2 的照片' }))
  assert.equal(requests.length, 2)
  const dialog = ui.getByRole('dialog')
  ui.fire.keyDown(document, { key: 'ArrowRight' })
  await ui.within(dialog).findByRole('heading', { name: '© Photographer 3' })
  assert.deepEqual(requests.at(-1), { view: 'photos', takenDate: date, stadium, cursor })
  assert.equal(ui.within(dialog).getByRole('button', { name: '下一張照片' }).disabled, true)
  ui.fire.keyDown(document, { key: 'Escape' })
  ui.fire.click(ui.getByRole('button', { name: '依地點' }))
  assert.equal(uploadLink(), '/gallery/submit/')
  ui.fire.click(await ui.findByRole('button', { name: '未填寫地點' }))
  await ui.findByRole('button', { name: '開啟 Photographer 1 的照片' })
  assert.deepEqual(requests.at(-1), { view: 'photos', stadium: '' })
  ui.fire.click(ui.getByRole('button', { name: '所有照片' }))
  assert.equal(uploadLink(), '/gallery/submit/')
  await ui.findByRole('button', { name: '開啟 Photographer 1 的照片' })
  assert.deepEqual(requests.at(-1), { view: 'photos' })
})

test('multi-photo submission inherits the current shared name and supports per-photo overrides and batch metadata', async (t) => {
  const { GallerySubmit } = await import('../src/pages/GallerySubmit.tsx')
  const ui = await mount(t, GallerySubmit, async () => assert.fail('unexpected network request'))
  const picker = ui.container.querySelector('input[type=file]')
  ui.fire.change(picker, { target: { files: [new File(['sample'], 'a.jpg', { type: 'image/jpeg' })] } })
  assert.equal(ui.queryByText('批次設定'), null)
  ui.fire.change(picker, { target: { files: [new File(['sample'], 'b.png', { type: 'image/png' })] } })
  const shared = ui.getByLabelText('共通攝影者')
  const names = ui.getAllByLabelText(/攝影者署名/)
  ui.fire.change(shared, { target: { value: '共通作者' } })
  assert.deepEqual(names.map((field) => field.value), ['共通作者', '共通作者'])
  ui.fire.change(names[1], { target: { value: '個別作者' } })
  ui.fire.change(shared, { target: { value: '新共通作者' } })
  assert.deepEqual(names.map((field) => field.value), ['新共通作者', '個別作者'])
  ui.fire.change(ui.getByLabelText('批次拍攝日期'), { target: { value: '2026-11-28' } })
  ui.fire.click(ui.getByRole('button', { name: '套用日期至全部照片' }))
  assert.deepEqual(ui.getAllByLabelText(/^拍攝日期/).map((field) => field.value), ['2026-11-28', '2026-11-28'])
  const location = ui.getByLabelText('批次拍攝地點')
  assert.equal(ui.within(location).getByRole('option', { name: 'Studio' }).value, 'Studio')
  ui.fire.change(location, { target: { value: 'Studio' } })
  ui.fire.click(ui.getByRole('button', { name: '套用地點至全部照片' }))
  assert.deepEqual(ui.getAllByLabelText('拍攝地點').map((field) => field.value), ['Studio', 'Studio'])
  ui.fire.click(ui.getByRole('button', { name: '使用共通攝影者' }))
  assert.equal(names[1].value, '新共通作者')
})

test('Generate success followed by GET failure prompts reload and confirms only when image loads', async (t) => {
  const { GalleryAdmin } = await import('../src/components/AdminGalleryMock.tsx')
  const id = photoId(1)
  const base = `/api/admin/gallery/photos/${id}/preview`
  let reads = 0
  let generates = 0
  const ui = await mount(t, GalleryAdmin, async (url) => {
    if (url === '/api/admin/gallery/photos?limit=20') {
      return Response.json({ data: { photos: [{ photoId: id, submissionId: id.replace('photo_', 'submission_'), status: 'pending', takenDate: '2026-11-28',
        photographerName: '測試作者', stadium: null, description: null, createdAt: '2026-11-28T00:00:00.000Z' }], nextCursor: null } })
    }
    if (url === base + '/generate') {
      generates++
      return Response.json({ data: { status: 'ready' } })
    }
    assert.equal(url, base)
    return ++reads <= 2 ? new Response(null, { status: 404 }) : new Response('RIFF0000WEBP', {
      headers: { 'content-type': 'image/webp' },
    })
  })
  const generate = await ui.findByRole('button', { name: '產生預覽' })
  assert.equal(reads, 1)
  assert.ok(ui.getByText('尚未產生安全預覽。'))
  ui.fire.click(generate)
  const retry = await ui.findByRole('button', { name: /安全預覽已產生，但圖片尚未載入/ })
  assert.equal(ui.queryByRole('button', { name: '產生預覽' }), null)
  ui.fire.click(retry)
  const image = await ui.findByRole('img', { name: '查看安全預覽' })
  assert.equal(ui.queryByText('安全預覽已產生，圖片已載入。'), null)
  ui.fire.load(image)
  await ui.findByText('安全預覽已產生，圖片已載入。')
  assert.equal(generates, 1)
})

test('lifecycle tab requires two deliberate actions before requesting permanent deletion', async (t) => {
  const { GalleryAdmin } = await import('../src/components/AdminGalleryMock.tsx')
  const id = photoId(1)
  const mutations = []
  const ui = await mount(t, GalleryAdmin, async (url, options) => {
    if (url === '/api/admin/gallery/photos?limit=20') return Response.json({data:{photos:[],nextCursor:null}})
    if (url === '/api/admin/gallery/lifecycle?status=hidden') return Response.json({data:{photos:[{
      photoId:id,photographerName:'Sample',takenDate:'2026-11-28',stadium:null,purgeAfter:null,revision:3,
    }],nextCursor:null}})
    if (url === '/api/admin/gallery/lifecycle?preview='+id) return new Response('RIFF0000WEBP',{
      headers:{'content-type':'image/webp'},
    })
    assert.equal(url, '/api/admin/gallery/lifecycle')
    mutations.push(options)
    return Response.json({data:{accepted:true}},{status:202})
  })
  ui.fire.click(ui.getByRole('tab',{name:'已下架'}))
  await ui.findByRole('img',{name:'查看安全預覽'})
  ui.fire.click(await ui.findByRole('button',{name:'永久刪除'}))
  assert.equal(mutations.length,0)
  ui.fire.click(ui.getByRole('button',{name:'確認永久刪除'}))
  await ui.findByText('已排入永久刪除，清理作業將處理。')
  assert.equal(mutations.length,1)
  assert.equal(mutations[0].headers['x-gallery-photo-revision'],'3')
})

test('rejected tab automatically displays safe previews and distinguishes missing previews from read failures', async (t) => {
  const { GalleryAdmin } = await import('../src/components/AdminGalleryMock.tsx')
  const ui = await mount(t, GalleryAdmin, async (url) => {
    if (url === '/api/admin/gallery/photos?limit=20') return Response.json({data:{photos:[],nextCursor:null}})
    if (url === '/api/admin/gallery/lifecycle?status=rejected') return Response.json({data:{
      photos:[1,2,3].map((number) => ({
        photoId:photoId(number),photographerName:'Sample',takenDate:'2026-11-28',stadium:null,purgeAfter:null,revision:3,
      })),nextCursor:null,
    }})
    if (url.endsWith(photoId(1))) return new Response('RIFF0000WEBP',{headers:{'content-type':'image/webp'}})
    if (url.endsWith(photoId(2))) return new Response(null,{status:404})
    assert.ok(url.endsWith(photoId(3)))
    return new Response(null,{status:503})
  })
  ui.fire.click(ui.getByRole('tab',{name:'已拒絕'}))
  await ui.findByRole('img',{name:'查看安全預覽'})
  await ui.findByText('尚未產生安全預覽。')
  await ui.findByRole('button',{name:/目前無法載入安全預覽/})
  assert.equal(ui.queryByRole('button',{name:'產生預覽'}),null)
})

test('restore with an uncertain response queries the exact photo and never repeats the POST', async (t) => {
  const { GalleryLifecycleList } = await import('../src/components/GalleryLifecycleList.tsx')
  const id = photoId(1)
  const path = '/api/admin/gallery/lifecycle'
  let writes = 0
  let checks = 0
  const Component = () => React.createElement(GalleryLifecycleList,{status:'rejected'})
  const ui = await mount(t, Component, async (url, options) => {
    if (url === path+'?status=rejected') return Response.json({data:{photos:[{
      photoId:id,photographerName:'Sample',takenDate:'2026-11-28',stadium:null,purgeAfter:null,revision:3,
    }],nextCursor:null}})
    if (url === path+'?preview='+id) return new Response(null,{status:404})
    if (url === path+'?state='+id) return ++checks === 1
      ? new Response(null,{status:503})
      : Response.json({data:{status:'pending',revision:4}})
    assert.equal(url,path)
    assert.equal(options.method,'POST')
    writes++
    return new Response(null,{status:409})
  })
  const restore = await ui.findByRole('button',{name:'恢復待審'})
  ui.fire.click(restore)
  const check = await ui.findByRole('button',{name:'查詢操作結果'})
  assert.equal(restore.disabled,true)
  ui.fire.click(check)
  await ui.findByText('照片已恢復待審。')
  assert.equal(ui.queryByRole('button',{name:'恢復待審'}),null)
  assert.equal(writes,1)
  assert.equal(checks,2)
})

for (const [locale, title, button] of [
  ['en','Photo submission','Submit photos'],
  ['zh-Hant','粉絲照片投稿','送出投稿'],
  ['ja','写真の投稿','写真を投稿'],
]) {
  test('submission actions and disabled state render in ' + locale, async (t) => {
    const { I18nProvider } = await import('../src/i18n/index.tsx')
    const { GallerySubmit } = await import('../src/pages/GallerySubmit.tsx')
    const Page = () => React.createElement(I18nProvider, { initialLocale: locale }, React.createElement(GallerySubmit))
    const ui = await mount(t, Page, async () => assert.fail('unconfigured form must not fetch'))
    assert.ok(ui.getByRole('heading',{name:title}))
    assert.equal(ui.getByRole('button',{name:button}).disabled,true)
  })
}
