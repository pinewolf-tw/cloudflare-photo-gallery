import { DurableObject } from 'cloudflare:workers'
import {
  GALLERY_RATE_LIMIT_SCHEMA_SQL,
  reserveGalleryRateLimit,
  type GalleryRateLimitSqlExecutor,
  type GalleryRateLimitStatementResult,
  type GalleryRateLimitTransactionalStorage,
} from './rateLimitState.ts'
import type {
  GalleryRateLimitAction,
  GalleryRateLimitResponse,
} from './protocol.ts'
import {
  GALLERY_RATE_LIMIT_PRODUCTION_RUNTIME_POLICIES,
  GALLERY_RATE_LIMIT_RUNTIME_POLICIES,
  isProductionRateLimitActivationAllowed,
} from './galleryRateLimitPolicy.ts'

export const GALLERY_RATE_LIMIT_POLICY_STATUS: string = 'APPROVED_PREVIEW_POLICY_V1'
export const GALLERY_RATE_LIMIT_PRODUCTION_POLICY_STATUS: string = 'APPROVED_PRODUCTION_POLICY_V1'

const OBJECT_NAME = /^gallery-rate-limit:v1:(create-draft|upload-attempt|finalize-attempt):[0-9a-f]{64}$/

export interface GalleryRateLimitWorkerEnv {
  GALLERY_RATE_LIMIT_ENVIRONMENT?: string
}

export class GalleryRateLimitDurableObject extends DurableObject<GalleryRateLimitWorkerEnv> {
  readonly #objectAction: GalleryRateLimitAction
  readonly #storage: GalleryRateLimitTransactionalStorage
  readonly #environment: string | undefined

  constructor(ctx: DurableObjectState, env: GalleryRateLimitWorkerEnv) {
    super(ctx, env)
    this.#objectAction = parseObjectAction(ctx.id.name)
    this.#environment = env.GALLERY_RATE_LIMIT_ENVIRONMENT
    if (this.#environment === 'preview' && isGalleryRateLimitPreviewPolicyApproved()) {
      ctx.storage.transactionSync(() => {
        initializeGalleryRateLimitSchema(ctx.storage.sql)
      })
    }
    this.#storage = new DurableObjectGalleryRateLimitStorage(ctx.storage)
  }

  reserveCreateDraft(request: unknown): GalleryRateLimitResponse {
    return this.#reserve('create-draft', request)
  }

  reserveUploadAttempt(request: unknown): GalleryRateLimitResponse {
    return this.#reserve('upload-attempt', request)
  }

  reserveFinalizeAttempt(request: unknown): GalleryRateLimitResponse {
    return this.#reserve('finalize-attempt', request)
  }

  #reserve(action: GalleryRateLimitAction, request: unknown): GalleryRateLimitResponse {
    if (this.#environment !== 'preview' || !isGalleryRateLimitPreviewPolicyApproved()) return unavailable()
    if (this.#objectAction !== action) return unavailable()
    return reserveGalleryRateLimit(
      this.#storage,
      request,
      action,
      GALLERY_RATE_LIMIT_RUNTIME_POLICIES[action],
      Math.floor(Date.now() / 1_000),
    )
  }
}

export class GalleryProductionRateLimitDurableObject extends DurableObject<GalleryRateLimitWorkerEnv> {
  readonly #objectAction: GalleryRateLimitAction
  readonly #ctx: DurableObjectState
  readonly #storage: GalleryRateLimitTransactionalStorage
  readonly #environment: string | undefined
  #schemaInitialized = false

  constructor(ctx: DurableObjectState, env: GalleryRateLimitWorkerEnv) {
    super(ctx, env)
    this.#objectAction = parseObjectAction(ctx.id.name)
    this.#ctx = ctx
    this.#environment = env.GALLERY_RATE_LIMIT_ENVIRONMENT
    this.#storage = new DurableObjectGalleryRateLimitStorage(ctx.storage)
  }

  reserveCreateDraft(request: unknown): Promise<GalleryRateLimitResponse> {
    return this.#reserve('create-draft', request)
  }

  reserveUploadAttempt(request: unknown): Promise<GalleryRateLimitResponse> {
    return this.#reserve('upload-attempt', request)
  }

  reserveFinalizeAttempt(request: unknown): Promise<GalleryRateLimitResponse> {
    return this.#reserve('finalize-attempt', request)
  }

  async #reserve(action: GalleryRateLimitAction, request: unknown): Promise<GalleryRateLimitResponse> {
    if (!await isProductionRateLimitActivationAllowed(
      this.#environment,
      GALLERY_RATE_LIMIT_PRODUCTION_POLICY_STATUS,
    )) return unavailable()
    if (this.#objectAction !== action) return unavailable()
    if (!this.#schemaInitialized) {
      try {
        this.#ctx.storage.transactionSync(() => {
          initializeGalleryRateLimitSchema(this.#ctx.storage.sql)
        })
        this.#schemaInitialized = true
      } catch {
        return unavailable()
      }
    }
    return reserveGalleryRateLimit(
      this.#storage,
      request,
      action,
      GALLERY_RATE_LIMIT_PRODUCTION_RUNTIME_POLICIES[action],
      Math.floor(Date.now() / 1_000),
    )
  }
}

function isGalleryRateLimitPreviewPolicyApproved(): boolean {
  // Changing this reviewed server-side status is the only activation path.
  // Request data, bindings, vars, and secrets cannot bypass this gate.
  return GALLERY_RATE_LIMIT_POLICY_STATUS === 'APPROVED_PREVIEW_POLICY_V1'
}

export class DurableObjectGalleryRateLimitStorage implements GalleryRateLimitTransactionalStorage {
  readonly #storage: DurableObjectStorage

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage
  }

  transactionSync<T>(callback: (sql: GalleryRateLimitSqlExecutor) => T): T {
    return this.#storage.transactionSync(() => callback(new DurableObjectGalleryRateLimitSqlExecutor(this.#storage.sql)))
  }
}

export class DurableObjectGalleryRateLimitSqlExecutor implements GalleryRateLimitSqlExecutor {
  readonly #sql: SqlStorage

  constructor(sql: SqlStorage) {
    this.#sql = sql
  }

  run(query: string, ...bindings: readonly unknown[]): GalleryRateLimitStatementResult {
    const cursor = this.#sql.exec(query, ...bindings)
    consumeCursor(cursor)
    return { changes: cursor.rowsWritten }
  }

  get(query: string, ...bindings: readonly unknown[]): Record<string, unknown> | undefined {
    const rows = consumeCursor(this.#sql.exec(query, ...bindings))
    if (rows.length > 1) throw new Error('Gallery rate limit query returned multiple rows.')
    return rows[0]
  }
}

export function initializeGalleryRateLimitSchema(sql: SqlStorage): void {
  for (const statement of splitSchemaStatements(GALLERY_RATE_LIMIT_SCHEMA_SQL)) {
    consumeCursor(sql.exec(statement))
  }
}

function consumeCursor(
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (const row of cursor) rows.push(row)
  return rows
}

function splitSchemaStatements(schema: string): string[] {
  return schema.split(';').map((statement) => statement.trim()).filter(Boolean)
}

function parseObjectAction(name: string | undefined): GalleryRateLimitAction {
  const match = typeof name === 'string' ? OBJECT_NAME.exec(name) : null
  if (!match) throw new Error('Invalid Gallery rate limit object identity.')
  return match[1] as GalleryRateLimitAction
}

function unavailable(): GalleryRateLimitResponse {
  return { protocolVersion: '1', status: 'DB_FAILURE', code: 'RATE_LIMIT_UNAVAILABLE' }
}
