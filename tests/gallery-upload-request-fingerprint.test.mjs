import assert from 'node:assert/strict'
import test from 'node:test'

import { fingerprintGalleryUploadRequest } from '../src/gallery/uploadRequestFingerprint.ts'

const base = {
  submissionId: 'submission_123e4567-e89b-42d3-a456-426614174000',
  contentSha256: 'a'.repeat(64),
  detectedMimeType: 'image/jpeg',
  byteSize: 1234,
  width: 1600,
  height: 900,
  orientation: 1,
  metadata: {
    takenDate: '2026-10-29',
    photographerName: 'Photographer',
    stadium: 'Stadium',
    description: null,
  },
}

test('upload request fingerprint is deterministic and binds every reviewed request field', async () => {
  const expected = await fingerprintGalleryUploadRequest(base)
  assert.match(expected, /^[0-9a-f]{64}$/u)
  assert.equal(await fingerprintGalleryUploadRequest(structuredClone(base)), expected)

  const variants = [
    { submissionId: 'submission_123e4567-e89b-42d3-a456-426614174001' },
    { contentSha256: 'b'.repeat(64) },
    { detectedMimeType: 'image/png' },
    { byteSize: 1235 }, { width: 1599 }, { height: 899 }, { orientation: 2 },
    { metadata: { ...base.metadata, takenDate: '2026-10-30' } },
    { metadata: { ...base.metadata, photographerName: 'Other' } },
    { metadata: { ...base.metadata, stadium: null } },
    { metadata: { ...base.metadata, description: 'Changed' } },
  ]
  for (const variant of variants) {
    assert.notEqual(await fingerprintGalleryUploadRequest({ ...base, ...variant }), expected)
  }
})

test('upload request fingerprint rejects malformed validated image identity', async () => {
  for (const variant of [
    { contentSha256: 'not-a-hash' }, { byteSize: 0 }, { width: 0 }, { height: 0 }, { orientation: 9 },
  ]) {
    await assert.rejects(fingerprintGalleryUploadRequest({ ...base, ...variant }), TypeError)
  }
})
