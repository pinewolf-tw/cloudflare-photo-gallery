# Architecture

Pages serves the React frontend and Gallery APIs. Pages uses D1 for workflow state and private R2 for originals and derivative objects. The Image Worker receives a narrow Service Binding request for verification, metadata removal, resizing and permanent watermarking. The Durable Object applies bounded retry-safe rate limits. The scheduled private Cleanup Worker uses revision and lease checks, exact object ownership and a verified deletion pass before retaining a minimal tombstone. Public gallery pagination and location aliases share a canonical SQL key.

Folders: src contains shared Gallery types and UI, functions contains Pages entries and the D1 repository, gallery-preview/functions contains reusable Gallery handlers, gallery-*-worker contains Worker implementations, migrations/gallery holds 0001–0008, and tests contains synthetic fixtures.
