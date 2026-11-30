// Reuse the reviewed Gallery maintenance gate. The gate itself is path-scoped
// and passes all non-Gallery requests through unchanged.
export { onRequest } from '../gallery-preview/functions/_middleware.ts'
