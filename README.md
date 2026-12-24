# lagor pro

Personal download-manager panel: a Cloudflare Worker (panel, API, direct
links) dispatches GitHub Actions runners that download direct links,
torrents, YouTube/Twitter media and streams, then store the result in
19 MB pieces in a private Telegram channel. The Worker streams the pieces
back as one file through signed, expiring `/dl/...` links.

## Upload reliability (v1.1.0)

Downloads run in parallel (per-list `max`), but uploads to Telegram are
serialized panel-wide through a FIFO lock in the Worker: only one runner
uploads at a time, the others wait with their downloaded file kept on the
runner. Every uploaded 19 MB piece is checkpointed in the panel as soon as
it lands, so if Telegram errors mid-upload only the missing pieces are
retried — in the same run, or on a later attempt from the checkpoint —
instead of downloading the file again from zero.
