# I18n Guidelines

Use this file before any multilingual or language-switching work. Read it before modifying pages, components, i18n resources, events, or fonts when the user request mentions any of:

- multilingual UI, i18n, translation, locale, language resources, language keys, language switch, switch language, language selector, language button, bilingual, multi-language, multi locale
- Chinese, English, Japanese, Korean, Thai, Arabic, Russian, Vietnamese, or any other named language
- language codes such as `zh_CN`, `en_US`, `ja`, `ko`, `th`
- non-English UI text, mixed-language UI text, font coverage, missing glyphs, tofu boxes, garbled text, or localized screenshots

## First Action

Before any write, call `get_i18n_config` through `batch_get`. If the task may need image/font resource checks, also call `list_assets`.

Inspect:

- `supportedLanguages`
- configured `languages`
- `languageCodes`
- `availableFonts`
- `defaultFonts`
- `recommendedLanguageFontBindings`
- `languagesRequiringFontSelection`
- existing `texts` / `textCount`
- existing language switch events when changing language controls

Do not create components, write translations, set default language, apply font schemes, or add `switch_language` events until the requested languages and fonts pass the checks below.

## Language Support

Use only language codes returned by `get_i18n_config.supportedLanguages`. If the requested language is unsupported, stop and tell the user it cannot be added through the current Designer language list.

Common mappings:

- Chinese: `zh_CN` unless the user explicitly requests another supported Chinese locale.
- English: `en_US` unless the user explicitly requests another supported English locale.


## Font Rule

AI may automatically choose fonts only for:

- Chinese (`zh_*`): default `alibaba_puhuiti`
- English (`en_*`): default `montserrat`

This also applies outside full multilingual workflows: any visible Chinese text must render with a Chinese-capable font, usually `alibaba_puhuiti`, unless the user selected another available Chinese font.

For every other language, including Japanese, Korean, Thai, Arabic, Russian, Vietnamese, and any other non-Chinese/non-English language:

1. Read current fonts from `get_i18n_config.availableFonts` or `list_assets.fonts`.
2. Present the available font names to the user.
3. Ask the user to choose one font for each non-Chinese/non-English language, or cancel using that language.
4. Do not continue with that language until the user explicitly chooses a font.

This rule also applies when the language already exists in the project. If `get_i18n_config.languagesRequiringFontSelection` contains a language, treat that language as not usable yet. Do not write translations, set it as default, apply it in a switch control, or add `switch_language` events until the user selects a font and you call `add_i18n_language` with that `fontName` to confirm it.

Never work around missing font confirmation by using short labels such as `TH`, by relying on an existing unconfirmed font binding, or by skipping `add_i18n_language`.

## Adding Or Confirming Languages

Use `add_i18n_language(languageCode, fontName?, setAsDefault?, enableI18n?)` through `batch_update`.

- For Chinese and English, `fontName` may be omitted only when the default recommendation is acceptable.
- For every other language, pass the user-selected `fontName`.
- If the language already exists but is listed in `languagesRequiringFontSelection`, call `add_i18n_language` again with the user-selected `fontName`; MCP will confirm/update that language instead of adding a duplicate.
- If MCP returns `LANGUAGE_FONT_SELECTION_REQUIRED`, stop, show `availableFonts`, and ask the user to select a font or cancel that language.

## Translations

After languages are configured and confirmed:

1. Use `list_i18n_texts` when you need existing keys.
2. For every affected text-bearing UI field, create or update an i18n key with `upsert_i18n_text`.
3. Provide translations for every configured language unless the user explicitly narrows the scope and MCP allows it.
4. Bind component text properties and supported `extraData` text fields with `bind_component_i18n_text`.
5. Do not simulate language switching by batch-changing labels with `modify_property`.

If `upsert_i18n_text` returns `LANGUAGE_FONT_SELECTION_REQUIRED`, stop and ask the user to choose a font for that language before continuing.

## Font Scheme

After binding visible text, apply `apply_i18n_font_scheme`.

- For whole-app multilingual UI, use `scope: "project"` when appropriate.
- For page-scoped changes, apply it to every affected page.
- Use `scheme:inherit` / default scheme unless the user selected another available scheme.
- Ensure language switch controls and option labels are included.

## Language Switch UI

Unless the user specifies another entry point, place the language switch control on the main/start page so users can find it immediately.

Choose the UI by the number of switchable languages:

- Exactly two languages: a direct toggle or two compact buttons is acceptable.
- More than two languages: prefer one primary language button/control that reveals selectable language options. Each option should bind its own `switch_language` event to the corresponding configured language.

Avoid placing three or more always-visible language buttons unless the user explicitly asks for that layout or runtime constraints make the compact selector impossible.

A single dropdown/value-change event cannot branch to multiple target languages unless MCP explicitly reports conditional action support. If conditional actions are not available, do not attach one ambiguous `switch_language` event to the parent selector. Use per-language option buttons/items with separate `switch_language` events, and use supported `modify_property` / `modify_style` actions only for showing or hiding the options UI.

The main switch label and every visible option label are normal multilingual content. Give them i18n keys, translations, binding, font-scheme coverage, and screenshot verification.

### Language Name Labels Follow The Current UI Language

Language-switch labels must use the **script of the current UI language**, not the native script of the target language in every locale. Font schemes switch with the UI language (`en_*` → Latin font, `zh_*` → Chinese font, etc.). If an English UI still shows `中文`, the English font will render tofu boxes.

Rules:

1. For each language-switch i18n key, every locale translation must be written in that locale's own writing system.
2. Do **not** reuse one native-script label (for example always `中文` / `日本語`) across all locales.
3. Do **not** mix scripts in one label (for example `中文/Chinese`, `ZH 中文`) unless every script in that string is covered by the current language font.
4. Keep `switch_language.targetLanguage` as the real language code; only the **visible label text** follows the current UI language.

Examples for a Chinese / English / Japanese switcher:

| Key purpose | `en_US` | `zh_CN` | `ja` |
| --- | --- | --- | --- |
| Switch to Chinese | `Chinese` | `中文` | `中国語` |
| Switch to English | `English` | `英文` | `英語` |
| Switch to Japanese | `Japanese` | `日文` | `日本語` |
| Language menu title | `Language` | `语言` | `言語` |

Forbidden patterns:

- `en_US: "中文"` while the control uses the English font scheme
- Copying the same CJK string into every locale "so users recognize the language"
- Using short ASCII codes such as `ZH` / `TH` only to hide a missing-font problem (font confirmation rules still apply for non-Chinese/non-English languages)

If the user explicitly asks for always-native labels (always show `中文` / `English` / `日本語` regardless of UI language), stop and tell them that requires a Chinese/CJK-capable fixed font on those controls instead of relying on the English font scheme. Do not silently keep native CJK labels on `en_*` with `montserrat`.

## Events

Before adding or updating language switch events:

1. Read `events-guidelines.md`.
2. Call `list_event_types`, `list_event_action_types`, and `list_events` for changed targets.
3. Confirm every `targetLanguage` exists in `get_i18n_config.languages`.
4. Confirm every non-Chinese/non-English target language is not listed in `languagesRequiringFontSelection`.
5. Add or update `switch_language` events through `batch_update`.
6. Re-read `list_events` and verify the event exists.

For `switch_language`, `actionParams` must be:

```json
{ "targetLanguage": "zh_CN", "refreshPage": false }
```

Use the actual configured target language code.

## Verification

Before finishing a multilingual task:

1. Re-read affected page trees/components and confirm text-bearing fields use i18n keys.
2. Confirm every text-capable component has the correct i18n font scheme or font family.
3. Verify language switch events with `list_events`.
4. Re-read language-switch related i18n keys and confirm each locale uses that locale's script (see **Language Name Labels Follow The Current UI Language**). Fix any `en_*` value that still contains CJK, or any mismatched-script label, before screenshotting.
5. Screenshot-check every affected page in every configured language when feasible. For each language screenshot, inspect the language-switch control area specifically:
   - Labels match the current UI language script (English UI shows Latin language names; Chinese UI shows Chinese names; Japanese UI shows Japanese names; and so on).
   - No tofu boxes, missing glyphs, garbled text, or mixed-script language buttons.
   - The rest of the page text also renders correctly in that language.
6. Inspect visible text for clipping, wrong font, and low contrast.
7. If temporarily changing `defaultLanguage` to capture screenshots, restore the original default language before finishing.

If screenshots show missing glyphs or garbled text for a non-Chinese/non-English language, do not hide the issue with short labels. Fix font selection/coverage or ask the user for a better font.

If an English (or other Latin-font) screenshot still shows Chinese/Japanese characters on a language button as boxes, fix the i18n translations to current-locale script names and re-screenshot. Do not "fix" it by removing the language control.
