import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GALLERY_TURNSTILE_TOKEN_MAX_LENGTH,
  GalleryTurnstileError,
  TURNSTILE_SITEVERIFY_URL,
  verifyGalleryTurnstile,
} from '../gallery-preview/functions/_lib/galleryTurnstile.ts'

const VALID = {
  token: 'mock-turnstile-token',
  secretKey: 'mock-secret-key',
  expectedHostname: 'gallery-preview-example.pages.dev',
  expectedAction: 'gallery_submit_init',
}

test('accepts an exact successful Siteverify response', async () => {
  const result = await verifyGalleryTurnstile({
    ...VALID,
    fetcher: mockJson({ success: true, hostname: VALID.expectedHostname, action: VALID.expectedAction }),
  })
  assert.deepEqual(result, { verified: true })
})

test('rejects missing, empty, overlong, and controlled tokens before fetch', async () => {
  for (const token of [undefined, null, '', 'bad\ntoken', 'a'.repeat(GALLERY_TURNSTILE_TOKEN_MAX_LENGTH + 1)]) {
    let calls = 0
    await rejectsCode(verifyGalleryTurnstile({
      ...VALID,
      token,
      fetcher: async () => { calls += 1; return new Response() },
    }), 'INVALID_TOKEN')
    assert.equal(calls, 0)
  }
})

test('rejects a missing secret key before fetch', async () => {
  let calls = 0
  await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    secretKey: '',
    fetcher: async () => { calls += 1; return new Response() },
  }), 'INVALID_CONFIGURATION')
  assert.equal(calls, 0)
})

test('rejects success=false, hostname mismatch, action mismatch, and missing fields', async () => {
  const payloads = [
    { success: false, hostname: VALID.expectedHostname, action: VALID.expectedAction, 'error-codes': ['secret-code'] },
    { success: true, hostname: 'attacker.invalid', action: VALID.expectedAction },
    { success: true, hostname: VALID.expectedHostname, action: 'wrong_action' },
    { success: true, action: VALID.expectedAction },
    { success: true, hostname: VALID.expectedHostname },
  ]
  for (const payload of payloads) {
    await rejectsCode(verifyGalleryTurnstile({ ...VALID, fetcher: mockJson(payload) }), 'VERIFICATION_FAILED')
  }
})

test('rejects non-2xx responses without parsing them as success', async () => {
  await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    fetcher: mockJson({ success: true, hostname: VALID.expectedHostname, action: VALID.expectedAction }, 500),
  }), 'VERIFICATION_FAILED')
})

test('rejects fetch failures and invalid JSON', async () => {
  await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    fetcher: async () => { throw new Error('private network detail') },
  }), 'VERIFICATION_FAILED')
  await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    fetcher: async () => new Response('{invalid', { status: 200 }),
  }), 'VERIFICATION_FAILED')
})

test('rejects timeout through the injected timeout setting', async () => {
  const fetcher = async (_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  })
  await rejectsCode(verifyGalleryTurnstile({ ...VALID, fetcher, timeoutMs: 5 }), 'VERIFICATION_FAILED')
})

test('rejects invalid response data types', async () => {
  for (const payload of [null, [], 'success', { success: 'true', hostname: VALID.expectedHostname, action: VALID.expectedAction }]) {
    await rejectsCode(verifyGalleryTurnstile({ ...VALID, fetcher: mockJson(payload) }), 'VERIFICATION_FAILED')
  }
})

test('uses the fixed official endpoint and standard form request', async () => {
  let observed
  const siteverifyIdempotencyKey = crypto.randomUUID()
  await verifyGalleryTurnstile({
    ...VALID,
    siteverifyIdempotencyKey,
    fetcher: async (input, init) => {
      observed = { input: String(input), init }
      return Response.json({ success: true, hostname: VALID.expectedHostname, action: VALID.expectedAction })
    },
  })
  assert.equal(observed.input, TURNSTILE_SITEVERIFY_URL)
  assert.equal(observed.init.method, 'POST')
  assert.equal(observed.init.headers['content-type'], 'application/x-www-form-urlencoded')
  assert.ok(observed.init.signal instanceof AbortSignal)
  const form = observed.init.body
  assert.ok(form instanceof URLSearchParams)
  assert.equal(form.get('secret'), VALID.secretKey)
  assert.equal(form.get('response'), VALID.token)
  assert.equal(form.get('idempotency_key'), siteverifyIdempotencyKey)
  assert.deepEqual([...form.keys()].sort(), ['idempotency_key', 'response', 'secret'])
})

test('fixed errors never expose token, secret, or Siteverify error codes', async () => {
  const token = 'PRIVATE_TURNSTILE_TOKEN'
  const secretKey = 'PRIVATE_TURNSTILE_SECRET'
  const downstreamCode = 'PRIVATE-DOWNSTREAM-CODE'
  const error = await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    token,
    secretKey,
    fetcher: mockJson({ success: false, 'error-codes': [downstreamCode] }),
  }), 'VERIFICATION_FAILED')
  assert.equal(error.message.includes(token), false)
  assert.equal(error.message.includes(secretKey), false)
  assert.equal(error.message.includes(downstreamCode), false)
})

test('all tests use injected fetchers and never require global network fetch', async () => {
  let mockCalls = 0
  await verifyGalleryTurnstile({
    ...VALID,
    fetcher: async () => {
      mockCalls += 1
      return Response.json({ success: true, hostname: VALID.expectedHostname, action: VALID.expectedAction })
    },
  })
  assert.equal(mockCalls, 1)
})

test('reports every fixed diagnostic category without remote values', async () => {
  const cases = [
    ['MISSING_SECRET', { secretKey: '', fetcher: mustNotFetch }],
    ['INVALID_ADAPTER_CONFIGURATION', { expectedAction: '', fetcher: mustNotFetch }],
    ['SITEVERIFY_FETCH_ERROR', { fetcher: async () => { throw new Error('PRIVATE_NETWORK_DETAIL') } }],
    ['SITEVERIFY_TIMEOUT', { fetcher: abortingFetcher, timeoutMs: 5 }],
    ['SITEVERIFY_HTTP_ERROR', { fetcher: mockJson({ private: 'PRIVATE_RESPONSE' }, 500) }],
    ['SITEVERIFY_INVALID_RESPONSE', { fetcher: async () => new Response('{PRIVATE_INVALID_JSON', { status: 200 }) }],
    ['SITEVERIFY_REJECTED_TOKEN', { fetcher: mockJson({ success: false, 'error-codes': ['invalid-input-response'], private: 'PRIVATE_TOKEN_DETAIL' }) }],
    ['SITEVERIFY_HOSTNAME_MISMATCH', { fetcher: mockJson({ success: true, hostname: 'PRIVATE_REMOTE_HOST', action: VALID.expectedAction }) }],
    ['SITEVERIFY_ACTION_MISMATCH', { fetcher: mockJson({ success: true, hostname: VALID.expectedHostname, action: 'PRIVATE_REMOTE_ACTION' }) }],
  ]

  for (const [expectedCategory, patch] of cases) {
    const diagnostics = []
    await rejectsCode(verifyGalleryTurnstile({
      ...VALID,
      ...patch,
      reportDiagnostic: (category) => diagnostics.push(category),
    }), patch.secretKey === '' || patch.expectedAction === '' ? 'INVALID_CONFIGURATION' : 'VERIFICATION_FAILED')
    assert.deepEqual(diagnostics, [expectedCategory])
    const encoded = JSON.stringify(diagnostics)
    for (const forbidden of ['PRIVATE', VALID.token, VALID.secretKey, VALID.expectedHostname, VALID.expectedAction]) {
      assert.equal(encoded.includes(forbidden), false)
    }
  }
})

test('maps official Siteverify rejection codes to fixed local categories only', async () => {
  const cases = [
    ['missing-input-secret', 'MISSING_SECRET'],
    ['invalid-input-secret', 'INVALID_ADAPTER_CONFIGURATION'],
    ['bad-request', 'INVALID_ADAPTER_CONFIGURATION'],
    ['internal-error', 'SITEVERIFY_FETCH_ERROR'],
    ['missing-input-response', 'SITEVERIFY_REJECTED_TOKEN'],
    ['invalid-input-response', 'SITEVERIFY_REJECTED_TOKEN'],
    ['timeout-or-duplicate', 'SITEVERIFY_REJECTED_TOKEN'],
    ['PRIVATE_UNKNOWN_CODE', 'SITEVERIFY_REJECTED_TOKEN'],
  ]
  for (const [remoteCode, expectedCategory] of cases) {
    const diagnostics = []
    await rejectsCode(verifyGalleryTurnstile({
      ...VALID,
      fetcher: mockJson({ success: false, 'error-codes': [remoteCode] }),
      reportDiagnostic: (category) => diagnostics.push(category),
    }), remoteCode === 'timeout-or-duplicate' ? 'INVALID_TOKEN' : 'VERIFICATION_FAILED')
    assert.deepEqual(diagnostics, [expectedCategory])
    assert.equal(JSON.stringify(diagnostics).includes(remoteCode), false)
  }
})

test('diagnostic reporter failures never change fail-closed verification', async () => {
  await rejectsCode(verifyGalleryTurnstile({
    ...VALID,
    fetcher: mockJson({ success: false, 'error-codes': ['invalid-input-response'] }),
    reportDiagnostic: () => { throw new Error('PRIVATE_LOGGER_FAILURE') },
  }), 'VERIFICATION_FAILED')
})

function mockJson(value, status = 200) {
  return async () => Response.json(value, { status })
}

async function mustNotFetch() {
  assert.fail('fetch must not run')
}

async function abortingFetcher(_input, init) {
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  })
}

async function rejectsCode(promise, code) {
  try {
    await promise
    assert.fail(`Expected ${code}.`)
  } catch (error) {
    assert.ok(error instanceof GalleryTurnstileError)
    assert.equal(error.code, code)
    return error
  }
}
