# Deployment Guide (All-in-One Single Server or Cloud R2)

Everything works inside **one single app**: website UI, upload password check, shared movie list, permanent video storage, HTTP Range streaming, and lossless FFmpeg MKV-to-MP4 remuxing.

## Option 1 (Simplest — One Single Server)

Run the included `Dockerfile` on **Oracle Cloud Always Free**, **Hetzner**, **DigitalOcean**, or **Railway** (with a persistent volume mounted at `/data`):

1. Set `UPLOAD_PASSWORD` (default is `123` if left empty for local testing).
2. Set `DATA_DIR=/data` (persistent disk where movies and the SQLite list are stored).
3. Run the Docker container on port `3000`.
4. Open the same URL on your mobile phone (to upload) and on your Lloyd Smart TV browser (to watch).

No separate Netlify site or cloud bucket is required in this mode.

## Option 2 (Optional — Add Cloudflare R2 Storage + Netlify)

If you prefer storing movies in **Cloudflare R2** (10 GB free tier) so large uploads go directly from your phone to cloud storage:

1. Create an R2 bucket, apply `r2-cors.json` in **Settings -> CORS Policy**, and create a Read & Write API token.
2. Add these 4 env vars to your server: `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (plus optional `R2_PUBLIC_URL` and `MAX_STORAGE_BYTES=10000000000`).
3. Optionally deploy `dist/` to Netlify using `netlify.toml` (uncomment the `/api/*` redirect) or `public/config.js` (`apiBaseUrl`).

## TV Remote Controls (YouTube Style)

- **Left button**: skip back `10s` (press repeatedly for `-20s`, `-30s`)
- **Right button**: skip forward `10s` (press repeatedly for `+20s`, `+30s`)
- **OK / Enter / Space**: Play / Pause
- **Down button**: jump to bottom buttons (`Play/Pause`, `-10s`, `+10s`, `1x/2x`, `Fullscreen`)
- **Up button**: return to video stage (and Up again to `Back`)
- **Back button (remote or browser)**: return to video list
- **Browser Forward button**: reopen the last video you watched

## Environment Variables

- `UPLOAD_PASSWORD`: backend upload password (defaults to `123` if unset)
- `SESSION_SECRET`: optional signing secret for upload sessions (auto-generated if empty)
- `PORT`: server port (default `3000`)
- `DATA_DIR`: persistent storage folder (default `./data`)
- `UPLOAD_PART_SIZE_MB`: chunk size in MB (min `5`, default `8`)
- `MAX_STORAGE_BYTES` / `MAX_FILE_BYTES`: optional byte limits (`0` = no app limit)
- `ALLOWED_ORIGIN`: comma-separated frontend origins if hosted on a separate domain
- `TRUST_PROXY`: `true` behind a reverse proxy for accurate IP rate limiting
- `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_REGION`, `R2_PUBLIC_URL`: optional Cloudflare R2 settings

## Notes

- Keep the mobile browser open while uploading; if interrupted, re-selecting the same file resumes from the last completed chunk.
- Lossless MKV remuxing preserves original quality without re-encoding, but older TVs may still show a compatibility error for unsupported codecs like HEVC/10-bit or DTS.
