# Assets Guidelines

Use this file when the request involves images, icons, backgrounds, or fonts.

## Query Assets

Use `batch_get([{ "type": "list_assets" }])` before referencing image or font assets.

Only use asset names or references returned by the `list_assets` result. Do not invent asset names or local absolute paths.

## Images

For image components or image-related properties, use the reference format returned by `list_assets` or the relative project asset value expected by the current component spec.

## AI-Generated Images

If the user asks for a new icon, image, background, or generated visual asset, create it only through `create_image_asset`. Never write files directly into the project `assets` directory.

Design or inspect the target control first. Before importing any AI-generated PNG, determine the required pixel size:

- If the user specified an image size, use that width and height.
- Otherwise use the target control's width and height from `batch_get` results for `get_component` or `get_page_tree`, or the values used when adding/updating the component.
- For page backgrounds, use the page/workspace resolution from the `get_project_summary` result in `batch_get` unless the user specified another size.

After the image is generated and before calling `create_image_asset`, always run the Skill Python script:

```text
python <this-skill-dir>/scripts/resize-image.py --input-path <absolute-temp-png-path> --width <targetWidth> --height <targetHeight>
```

Use the script's returned `imagePath` for `create_image_asset`, even when `resized` is false. If `python` is unavailable, Pillow is missing, or the script fails to run, then and only then resize the PNG yourself with available AI/tool capabilities before calling `create_image_asset`. Do not import a generated image whose final `width` and `height` do not match the required target size.

When creating the asset, pass the absolute temporary PNG file path as `imagePath` and pass the same `targetWidth` and `targetHeight`. Do not pass base64 image content. The MCP layer validates that the file exists, is a legal PNG, has readable dimensions, and exactly matches the target size before copying it into the workspace `assets` directory. If `create_image_asset` returns `IMAGE_SIZE_MISMATCH`, run `<this-skill-dir>/scripts/resize-image.py` and retry with the returned `imagePath`; only resize manually if the Skill script cannot run.

Generated image names must follow the project asset naming rule:

- Use only English letters, numbers, and underscores.
- The name must start with a letter or underscore.
- Do not use spaces, hyphens, Chinese characters, or special symbols.
- Use PNG only. The `.png` suffix is optional when calling `create_image_asset`, but the stored asset will be PNG.
- Good examples: `icon_settings`, `btn_submit_bg`, `page_home_logo`.

For icons, button images, and small decorative UI elements, prefer transparent backgrounds. Use opaque backgrounds only for full backgrounds or when the user explicitly asks for one.

After `create_image_asset` succeeds, use only the returned `assetName` in component properties such as `img_path`, `src_released`, `src_pressed`, `bg_img_src`, or other `LVGL/ImageSrc` fields.

## Fonts

Only the default built-in English font is currently supported. Do not use custom font assets or language-specific font assets, even if the user requests another language or font.

Font size and font family are style updates:

```text
update_component_style(componentWid, pageId, "main", "default", "font_size", 24)
update_component_style(componentWid, pageId, "main", "default", "font_family", "montserrat")
```

Prefer changing only `font_size`. Set `font_family` only when needed, and use `montserrat` as the explicit default English font.

## Unsupported Asset Operations

Current MCP tools can list assets, create PNG image assets, and reference assets. The Skill Python script can resize temporary generated PNG files before import. If the user asks to import external files, delete assets, rename assets, or generate non-PNG assets and no MCP tool supports it, explain that the current MCP toolset does not support that operation yet.
