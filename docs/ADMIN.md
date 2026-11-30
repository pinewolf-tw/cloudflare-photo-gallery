# Administrator guide

Sign in through Access at /admin/. The Gallery checks the app's Access JWT and the permitted-email setting again before serving administration data.

## Review and publish

1. Open Pending. Generate a safe preview and wait for its confirmation. Inspect the photo and its attribution before choosing Approve or Reject.
2. Approved photos appear in Published. Unpublish a photo to take it out of the public gallery without deleting its original. Use Hidden to restore publication.
3. A rejected photo can be restored to Pending. Inspect the retention deadline in the list before deciding whether to keep it.

If an operation's result is unknown, refresh or check the photo's record before retrying. Its actual state may have changed even when a response was lost. The app does not retry admin mutations automatically.

## Permanent deletion and retention

To delete a Hidden or Rejected photo, select permanent deletion and review the confirmation. The operation is queued. The scheduled Worker removes only eligible originals and derivative objects, then retains a minimal D1 tombstone and audit evidence. It does not restore deleted media.

The default retention period is 30 days for Pending and 5 days for Rejected. Published and Hidden photos do not expire automatically. Unresolved processing writes stay blocked. Leave them for reconciliation; do not manually delete guessed object keys or force state transitions. If the scheduled cleanup is skipped, follow TROUBLESHOOTING.md.
