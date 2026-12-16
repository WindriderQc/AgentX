# Offline image recipe checks

These two commands inspect a private installation using saved files. They
never start ComfyUI, import model code, send a prompt or modify a profile.
Keep the inventory, node snapshot, Workshop view, template files and reports
outside public Git. Use a trusted installation and manifest. Installed
symlinks are followed.

## Inputs

Use a JSON object with `schema` set to `agentx.image-check.v1`. The keys of
`components` are local aliases. For each, give the `file` relative to the
worker's models folder, exact positive `bytes` and lowercase `sha256` from
a trusted, pinned source. Pin each part independently, including a reused
decoder. The file must be a single safetensors filename in
`diffusion_models`, `text_encoders` or `vae`.

Each `recipes` entry names a family, integer step count and component aliases
in `parts`. For example, this fragment checks an existing profile.

```json
{
  "recipes": {
    "baseline": {
      "installedProfile": "quick",
      "family": "klein",
      "steps": 4,
      "parts": { "diffusion": "generator", "encoder": "text", "vae": "decoder" }
    }
  }
}
```

Use `weightDtype` for an explicit loader cast and `sampling` for a
checkpoint-specific schedule. For an installed `klein` or `qwen21` entry
the checker matches the Workshop profile, pixel budget and worker eligibility
and builds the graphs through Core's execution builder. Set `WORKER_ID` to
the ID in the saved Workshop response. A missing worker allowlist covers all
profiles. Operator-supplied snapshots must come from the same deployment and
worker revision. The digest binds the saved node bytes to the inventory,
but cannot establish their freshness or origin.

## Run

On the worker, use Python 3 and the exact pinned node schema the supervisor
reads. The optional full digest pass streams every file, so plan for disk
I/O. Omitting `--hash` checks headers, tensor layout and sizes only. A
`header-only` component cannot pass the second command.

```sh
python3 -B integrations/local-images/inspect_components.py \
  --root "$COMFY_ROOT" --object-info "$NODE_SNAPSHOT" --hash \
  < "$MANIFEST" > "$INVENTORY"
```

On the review machine, use the same inventory, manifest and unmodified node
snapshot with a saved JSON response from `GET /api/images/workshop`. The
template directory can be empty for installed recipes.

```sh
node core/scripts/check-image-recipes.js "$MANIFEST" "$INVENTORY" \
  "$NODE_SNAPSHOT" "$WORKSHOP_VIEW" "$WORKER_ID" "$TEMPLATE_DIR" > "$RESULT"
```

The inventory command reports missing and invalid parts individually. The
Node command exits 0 for all static checks passed, 2 for a report containing
blocked recipes and 1 for invalid input or a read error. Inspect `problems`
per recipe even when some shapes pass. The report includes deterministic
graph digests for a 1024-square request with zero, one and two synthetic
filenames. It checks node and port availability, links, literal values,
dynamic options and ordered reference slots. Loader file lists in a captured
schema can be stale. The separate inventory verifies actual filenames and
contents. Input images are placeholders.

## Experimental graph

The installation check covers the FLUX.2 Klein and Qwen recipes. A
`flux3-distilled` result here checks the experimental TextGenerateV2 graph.
It does not verify an installed [creation profile](LOCAL_IMAGES.md#optional-creation-profile).
The production creation builder v3 uses TextGenerate and its own pinned
instruction. Check that worker's catalogue and the saved execution separately.

The offline `flux3-distilled` adapter takes 16 steps, a distinct `captioner`
part under `text_encoders`, and no loader override or sampling setting.
Provide the pinned public Comfy template files as `creation.json` and
`edit.json`. The manifest's `templates.creation` and `templates.edit` each
need the file's `sha256` and the `systemSha256` of the exact UTF-8 instruction
in a single matching multiline string node. The checker reads the matching
instruction as data. It never executes the downloaded graph.

The adapter follows the effective Euler/simple settings in the public
[creation](https://github.com/Comfy-Org/workflow_templates/blob/c79bd14a083bd9358ae07ae2a2e483955407f1b3/templates/image_flux3_klein_distilled_t2i.json)
and [edit](https://github.com/Comfy-Org/workflow_templates/blob/c79bd14a083bd9358ae07ae2a2e483955407f1b3/templates/image_flux3_klein_distilled_image_edit.json)
templates. It sends ordered originals directly to the caption and edit
nodes. The [caption slots](https://github.com/Comfy-Org/ComfyUI/blob/v0.49.0/comfy_extras/nodes_textgen.py)
start at one, the [edit slots](https://github.com/Comfy-Org/ComfyUI/blob/v0.49.0/comfy_extras/nodes_edit_model.py)
at zero. The first reference sets the output latent's aspect ratio.
The worker's integer resolution heuristic does not account for dynamic
megapixel inputs. Measure memory and validate actual dimensions separately
before designing a live route.

The check targets stock ComfyUI. It rejects versions predating
[TextGenerateV2 in 0.44](https://github.com/Comfy-Org/ComfyUI/blob/v0.44.0/comfy_extras/nodes_textgen.py)
and checks the actual schema, including the optional controls the graph
supplies. A pass cannot qualify a precision, guarantee memory fit, establish
output quality or enable dispatch. The experimental edit graph stays
outside Core’s live builder. Follow the [heavy-work queue](HEAVY_WORK_QUEUE.md)
for any model invocation and the [live qualification checks](LOCAL_IMAGES.md#qualification)
before changing placement.
