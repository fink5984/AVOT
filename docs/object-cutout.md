# Cutting silver / Judaica photos

Photos added with "תמונות חפצים" on the item's page (the header icon, the gallery, or a drop on "all photos") are cut
from any backdrop by the BiRefNet model, in their own job (`CUTOUT`, one at a time), only after "finish item" in the
gallery. The camera screen of books is unchanged (green screen). Nothing is redrawn: the item keeps the camera's pixels
and proportions; only the backdrop, one equal brightness gain and a contact shadow are added. The original is never
touched.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `CUTOUT_ENGINE` | `local` | `local`: child process on the web server. `remote`: the separate service. `off`: no cutting |
| `CUTOUT_THREADS` | `8` | CPU threads of one cut |
| `CUTOUT_MODEL_DIR` | `.data/models` | the model (about 970 MB), downloaded at the first cut and checked by MD5 |
| `CUTOUT_SERVICE_URL`, `CUTOUT_SERVICE_TOKEN` | | for `remote` (token: 24+ characters) |
| `CUTOUT_USD_PER_GB_MINUTE`, `CUTOUT_USD_PER_VCPU_MINUTE` | Railway's | rates of the cost report |

One cut needs about 7 GB of memory for about a minute (measured on a desktop PC without a GPU).

## Moving it to a separate service

1. A second service from the same repository, start command `node apps/web/cutout-engine/server.mjs`, with
   `CUTOUT_SERVICE_TOKEN`.
2. On the web service: `CUTOUT_ENGINE=remote`, `CUTOUT_SERVICE_URL`, the same token.

Nothing else changes; measurements keep arriving in the same report (Settings > עלות חיתוך).

## Deploying

- Migration `20261214090000_object_cutout` (a job type and the `CutoutRun` table) must be on the database first.
- `.npmrc` skips the GPU download of `onnxruntime-node`.
- A new deployment has an empty disk: the first cut after it downloads the model again.
