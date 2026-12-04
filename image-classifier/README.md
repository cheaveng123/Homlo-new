# HireNow image classifier (NSFW.js)

A small, free, self-hosted service that rates job photos with the open
[NSFW.js](https://github.com/infinitered/nsfwjs) model. The HireNow API sends
each uploaded job photo here and flags the listing for a moderator when the
photo looks sexual or suggestive. Flags never hide a listing.

- Model: NSFW.js MobileNetV2, bundled in the package (nothing downloaded at start).
- Runs on TensorFlow.js with the WebAssembly backend; no GPU or native TensorFlow.
- About 30 ms per photo and about 200 MB of memory, so Render's free plan is enough.
- The API sends the photo bytes, so this service never fetches URLs.

## API

```
POST /classify     body: image bytes (JPEG, PNG, WebP, GIF, AVIF, TIFF)
                   header: Authorization: Bearer <CLASSIFIER_TOKEN>
-> 200 {"scores":{"drawing":0.01,"hentai":0,"neutral":0.97,"porn":0.01,"sexy":0.01},"ms":30}
   401 wrong token · 413 over 8 MB · 422 not an image

GET /health        -> {"ok":true,"model":"MobileNetV2"}
```

How the API turns scores into flags (`server/trust/auto-flags/image-rules.ts`):
porn + hentai 60% or more is a high-severity flag, 30% or more medium, and
sexy 60% or more is a medium "suggestive" flag.

## Run locally

```bash
npm install
ALLOW_NO_TOKEN=true PORT=8787 npm start
curl -X POST --data-binary @photo.jpg http://localhost:8787/classify
npm test
```

## Settings

| Variable | Default | |
| --- | --- | --- |
| `CLASSIFIER_TOKEN` | (required) | Shared secret, 24+ characters. The API sends it as a Bearer token. |
| `PORT` | 8080 | |
| `NSFW_MODEL` | MobileNetV2 | `MobileNetV2Mid` or `InceptionV3` are more accurate but bigger and slower. |
| `MAX_IMAGE_BYTES` | 8 MB | |
| `ALLOW_NO_TOKEN` | | `true` only for local testing. |

## Deploy and connect

Deploy on Render with `image-classifier/render.yaml` (see the comments in it),
then set two secrets on the Supabase function `api`:

- `AUTO_FLAG_IMAGE_CLASSIFIER_URL`: the Render URL, e.g. `https://hirenow-image-classifier.onrender.com`
- `AUTO_FLAG_IMAGE_CLASSIFIER_TOKEN`: the `CLASSIFIER_TOKEN` value Render generated

On the free plan Render puts the service to sleep after 15 idle minutes. The
API's trust sweep (every 5 minutes) pings `/health` to keep it awake. If it is
asleep anyway, the photo check fails open, is recorded in `check_errors`, and
the sweep retries it later.
