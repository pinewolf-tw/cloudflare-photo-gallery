import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { changeGalleryLifecycle, runGalleryPhotoCleanup } from '../gallery-preview/functions/_lib/galleryPhotoLifecycle.ts'
import { onRequest } from '../gallery-preview/functions/api/admin/gallery/lifecycle.ts'
import { GalleryService } from '../src/gallery/service.ts'
import { GalleryD1Repository } from '../functions/_lib/galleryD1Repository.ts'

const migrationDir = new URL('../migrations/gallery/', import.meta.url)
const migrations = readdirSync(migrationDir).sort()
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const photo = (n) => 'photo_' + uuid(n)
const submission = 'submission_' + uuid(100)
const stamp = '2026-11-01T00:00:00.000Z'
const now = () => new Date('2035-11-28T00:00:00.000Z')
const original = (n) => `originals/${submission}/${photo(n)}/object_${uuid(n)}`
const derived = (n,v,kind) => `derived/${photo(n)}/v${v}/attempt_${uuid(n)}/${kind}.webp`
const preview = (n,v) => `admin-preview/${photo(n)}/v${v}/attempt_${uuid(n)}/preview.webp`
const webp = Uint8Array.of(82,73,70,70,12,0,0,0,87,69,66,80,86,80,56,32,0,0,0,0)

function fixture(t, { migrate = true, countTriggerUpdates = false } = {}) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec('PRAGMA foreign_keys=ON')
  for (const name of migrations.filter((name) => migrate || !name.startsWith('0008'))) {
    sql.exec(readFileSync(new URL(name,migrationDir),'utf8'))
  }
  sql.prepare(`INSERT INTO gallery_submissions(id,source,status,draft_expires_at,expected_photo_count,created_at,uploader_nickname)
    VALUES(?,'admin','pending',?,25,?,'Test submitter')`).run(submission,stamp,stamp)
  const rows = new Map()
  const putPhoto = (n,status,purge=null) => {
    sql.prepare(`INSERT INTO gallery_photos (id,submission_id,status,sort_order,upload_idempotency_key,taken_date,
      photographer_name,stadium,description,original_object_key,original_sha256,original_mime_type,original_bytes,
      original_orientation,original_width,original_height,rejected_at,purge_after,created_at,updated_at)
      VALUES(?,?,?,?,?,'2026-11-01','Example','Example venue','Example text',?,?,'image/jpeg',12,1,16,16,?,?,?,?)`)
      .run(photo(n),submission,status,n,'upload-'+n,original(n),'a'.repeat(64),status==='rejected'?stamp:null,purge,stamp,stamp)
    rows.set(original(n),webp.buffer)
  }
  const db = {
    prepare(query) {
      const s=sql.prepare(query)
      return {bind(...args) {
        return {all:async()=>({results:s.all(...args)}),first:async()=>s.get(...args)??null,run:async()=>exec(),exec}
        function exec() {
          if (/^\s*SELECT\b/i.test(query)) return {success:true,results:s.all(...args),meta:{changes:0}}
          const changes = Number(s.run(...args).changes)
          return {success:true,results:[],meta:{changes:countTriggerUpdates && changes === 1
            && query.includes('SET status=?, purge_after=NULL') && args[0] === 'pending' ? 2 : changes}}
        }
      }}
    },
    async batch(stmts) {
      sql.exec('BEGIN')
      try {const r=stmts.map((s)=>s.exec());sql.exec('COMMIT');return r}
      catch(e){sql.exec('ROLLBACK');throw e}
    },
  }
  const bucket = {
    async get(key) {const b=rows.get(key);return b?{size:b.byteLength,arrayBuffer:async()=>b}:null},
    async list({prefix,limit}) {return {objects:[...rows.keys()].filter((k)=>k.startsWith(prefix)).slice(0,limit).map((key)=>({key})),truncated:false}},
    async delete(keys) {for(const k of keys)rows.delete(k)},
  }
  const current = (n)=>sql.prepare('SELECT * FROM gallery_photos WHERE id=?').get(photo(n))
  const change = (n,action,revision=current(n).revision)=>changeGalleryLifecycle(db,bucket,photo(n),action,'admin@example.test',revision)
  return {sql,db,bucket,rows,putPhoto,current,change}
}

test('migration preserves existing rejection deadlines and grants existing pending a new full window', (t) => {
  const f=fixture(t,{migrate:false})
  f.putPhoto(1,'pending')
  f.putPhoto(2,'rejected','2035-12-28T00:00:00.000Z')
  f.sql.exec(readFileSync(new URL('0008_gallery_photo_lifecycle.sql',migrationDir),'utf8'))
  assert.ok(Date.parse(f.current(1).purge_after)>Date.now()+29*86_400_000)
  assert.equal(f.current(2).purge_after,'2035-12-28T00:00:00.000Z')
})

test('pending finalization, rejection, restoration and republication use the specified states and deadlines', async (t) => {
  const f=fixture(t,{countTriggerUpdates:true})
  f.putPhoto(1,'uploading')
  f.sql.prepare("UPDATE gallery_photos SET status='pending',updated_at=? WHERE id=?").run(stamp,photo(1))
  assert.equal(f.current(1).purge_after,'2026-12-01T00:00:00.000Z')
  const service=new GalleryService({repository:new GalleryD1Repository(f.db),objects:f.bucket,
    clock:{now},ids:{next:()=>crypto.randomUUID()},tokens:{},imageValidator:{},imageProcessor:{}})
  await service.rejectPhoto(photo(1),'admin@example.test','first')
  assert.equal(f.current(1).purge_after,'2035-12-03T00:00:00.000Z')
  assert.equal(await f.change(1,'restore'),'accepted')
  assert.ok(Date.parse(f.current(1).purge_after)>Date.now()+29*86_400_000)
  await service.rejectPhoto(photo(1),'admin@example.test','second')
  assert.equal(f.current(1).purge_after,'2035-12-03T00:00:00.000Z')
  f.putPhoto(2,'hidden')
  const keys=['display','thumbnail'].map((kind)=>derived(2,1,kind))
  f.sql.prepare('UPDATE gallery_photos SET active_version=1,active_display_object_key=?,active_thumbnail_object_key=?,published_at=? WHERE id=?').run(...keys,stamp,photo(2))
  for(const key of keys) f.rows.set(key,webp.buffer)
  assert.equal(await f.change(2,'republish',1),'conflict')
  assert.equal(await f.change(2,'republish'),'accepted')
  assert.equal(f.current(2).status,'approved')
  assert.equal(f.current(2).purge_after,null)
  assert.equal(await f.change(2,'delete'),'conflict')
})

test('one shared cleanup deletes full history, retries partial R2 failure and preserves neighbouring photos', async (t) => {
  const f=fixture(t)
  const due='2035-11-27T00:00:00.000Z'
  f.putPhoto(1,'hidden'); f.putPhoto(2,'rejected',due); f.putPhoto(3,'pending')
  f.sql.prepare("UPDATE gallery_photos SET purge_after=? WHERE id=?").run(due,photo(3))
  f.putPhoto(4,'approved',due)
  for(const key of [derived(1,1,'thumbnail'),derived(1,2,'display'),preview(1,2),preview(1,3),derived(4,1,'display')]) {
    f.rows.set(key,webp.buffer)
  }
  assert.equal(await f.change(1,'delete'),'accepted')
  assert.equal(await f.change(1,'republish'),'conflict')
  const del=f.bucket.delete
  let attempts=0
  f.bucket.delete=async(keys)=>{
    if(++attempts===1){await del(keys.slice(0,1));throw Error('R2 acknowledgement lost')}
    await del(keys)
  }
  const first=await runGalleryPhotoCleanup(f.db,f.bucket,now)
  assert.deepEqual(first,{completed:2,deferred:1})
  assert.equal(await runGalleryPhotoCleanup(f.db,f.bucket,now).then((r)=>r.completed),1)
  for(const n of [1,2,3]){
    assert.equal(f.current(n).status,'deleted')
    assert.equal(f.current(n).photographer_name,'[deleted]')
    assert.equal(f.current(n).description,null)
  }
  assert.deepEqual([...f.rows.keys()].sort(),[derived(4,1,'display'),original(4)].sort())
  assert.equal(f.current(4).status,'approved')
})

test('cleanup never deletes a mismatched key or overlaps a live lease', async (t) => {
  const f=fixture(t)
  f.putPhoto(1,'hidden')
  f.putPhoto(2,'hidden')
  assert.equal(await f.change(1,'delete'),'accepted')
  f.sql.prepare('UPDATE gallery_photo_cleanup SET owner=?,lease_until=? WHERE photo_id=?')
    .run('other-owner',now().getTime()+5000,photo(1))
  assert.deepEqual(await runGalleryPhotoCleanup(f.db,f.bucket,now),{completed:0,deferred:0})
  f.sql.prepare("UPDATE gallery_photo_cleanup SET lease_until=0 WHERE photo_id=?").run(photo(1))
  f.sql.prepare('UPDATE gallery_photos SET original_object_key=? WHERE id=?').run(original(2)+'-unexpected',photo(1))
  assert.equal((await runGalleryPhotoCleanup(f.db,f.bucket,now)).deferred,1)
  assert.equal(f.rows.has(original(2)),true)
  assert.equal(f.rows.has(original(1)),true)
})

test('a restored or approved photo is rechecked after the expiry scan', async (t) => {
  const f=fixture(t)
  f.putPhoto(1,'rejected','2035-11-27T00:00:00.000Z')
  f.putPhoto(2,'pending','2035-11-27T00:00:00.000Z')
  const batch=f.db.batch
  let raced=false
  f.db.batch=async(stmts)=>{
    if(!raced){
      raced=true
      f.sql.prepare("UPDATE gallery_photos SET status='pending',updated_at=? WHERE id=?")
        .run(now().toISOString(),photo(1))
      f.sql.prepare("UPDATE gallery_photos SET status='approved',purge_after=NULL WHERE id=?").run(photo(2))
    }
    return batch(stmts)
  }
  assert.equal((await runGalleryPhotoCleanup(f.db,f.bucket,now)).completed,0)
  assert.equal(f.current(1).purge_after,'2035-12-28T00:00:00.000Z')
  assert.deepEqual([...f.rows.keys()],[original(1),original(2)])
})

test('Access-protected hidden and rejected lists provide real cursor pages', async (t)=>{
  const f=fixture(t)
  for(let id=1;id<=21;id++)f.putPhoto(id,'hidden')
  f.putPhoto(29,'rejected','2035-12-01T00:00:00.000Z')
  const {publicKey,privateKey}=await generateKeyPair('RS256')
  const key=await exportJWK(publicKey)
  Object.assign(key,{kid:'unit',alg:'RS256'})
  const issuer='https://lifecycle-test.cloudflareaccess.com', audience='unit-lifecycle-aud'
  const email='admin@example.test'
  const token=await new SignJWT({email,type:'app'}).setProtectedHeader({alg:'RS256',kid:'unit'})
    .setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(privateKey)
  const originalFetch=globalThis.fetch
  globalThis.fetch=async()=>Response.json({keys:[key]})
  t.after(()=>{globalThis.fetch=originalFetch})
  const env={GALLERY_DB:f.db,GALLERY_BUCKET:f.bucket,GALLERY_ACCESS_TEAM_DOMAIN:issuer,
    GALLERY_ACCESS_AUD:audience,GALLERY_ACCESS_ADMIN_EMAILS:email}
  const request=(query,authenticated=true)=>onRequest({env,request:new Request('https://preview.example.test/api/admin/gallery/lifecycle?'+query,
    {headers:authenticated?{'cf-access-jwt-assertion':token}:{}})})
  assert.equal((await request('status=hidden',false)).status,401)
  const a=await (await request('status=hidden')).json()
  assert.equal(a.data.photos.length,20)
  assert.equal(a.data.nextCursor,photo(20))
  const b=await (await request('status=hidden&cursor='+a.data.nextCursor)).json()
  assert.deepEqual(b.data.photos.map((p)=>p.photoId),[photo(21)])
  const c=await (await request('status=rejected')).json()
  assert.deepEqual(c.data.photos.map((p)=>p.photoId),[photo(29)])
  assert.equal((await request('state='+photo(29),false)).status,401)
  assert.deepEqual((await (await request('state='+photo(29))).json()).data,{status:'rejected',revision:0})
  assert.equal((await request('preview='+photo(29))).status,404)
  const keys=['display','thumbnail'].map((kind)=>derived(1,1,kind))
  f.sql.prepare('UPDATE gallery_photos SET active_version=1,active_display_object_key=?,active_thumbnail_object_key=?,published_at=? WHERE id=?')
    .run(...keys,stamp,photo(1))
  assert.equal((await request('preview='+photo(1))).status,503)
  f.rows.set(keys[1],webp.buffer)
  const privatePreview=await request('preview='+photo(1))
  assert.equal(privatePreview.status,200)
  assert.equal(privatePreview.headers.get('cache-control'),'private, no-store')
  const read=new GalleryService({repository:new GalleryD1Repository(f.db),objects:f.bucket,
    clock:{now},ids:{},tokens:{},imageValidator:{},imageProcessor:{}})
  assert.equal(await read.getSimpleV1PublicPhotoMedia(photo(29),1,'display'),null)
  assert.equal(await read.getSimpleV1PublicPhotoMedia(photo(1),1,'thumbnail'),null)
})
