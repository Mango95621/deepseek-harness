/**
 * The architecture standards this gate enforces, distilled from the codebases they govern.
 *
 * A standard here is not a machine's configuration: it names no absolute path, so the same
 * table holds for every checkout and every machine. Each profile carries the workspace-
 * relative markers that identify the project it governs — a tree that holds them is that
 * project, wherever it sits — and the layers below are workspace-relative too, so a layer is
 * the directory a checkout has, not the one a disk happens to have.
 *
 * A standard states more than the direction where its project states more: a layer may name
 * the callers it accepts, which is how an exclusive reference is written, and a layer may name
 * the tier it is held at, which is how a frozen or controlled directory is written. Both are
 * the project's own rules, read from the same document the layers come from.
 *
 * Every table below was read out of the project's own architecture document and then checked
 * against its tree, because the document and the tree can disagree:
 *
 * - `yx-os-app` is the车机 application matrix. Its five-layer stack is `YX_Docs/app框架设计.md`
 *   §2.2 (业务 App → WorkCenter → CommonLib → SDK → framework jars). The app layer is the set
 *   of modules that actually declare `yaxon.android.application` in their build script: that is
 *   15 modules, the 13 the document tabulates plus `YX_FactoryApp` and `YX_FotaApp`, which the
 *   document leaves out but the code answers for. `YX_PreInstall_App` is not one — it declares
 *   no application plugin — so it is in no layer, and a write there is judged by nothing.
 * - `yx-os-mcu` is the project's MCU architecture — one architecture, not one tree's layout.
 *   Its layers are `source/app → source/dal → source/hal → source/hal/aclib`, one direction
 *   only. The architecture registers its own directories in the engineering record each of
 *   its trees carries — its `structure.md` §1, the directory-to-tier table from
 *   《MCU端RTOS专项》3.1 — and its direction rule in the coding-rules coprocessor reference §2;
 *   every MCU tree of the product carries that layering, and the
 *   coprocessor application tree and its boot tree are two of them. The paths here are the
 *   architecture's own, so a tree is governed wherever it sits and under whatever parent
 *   directories it was checked out.
 * - `yx-os-app-src` is the project's firmware architecture, the C engineering tree its coding
 *   rules are written for: `app → features → common → al/api → al/c → osdrv`. Two restrictions
 *   sit on top of the direction there, both from the same document — the business modules reach
 *   neither the adaptation layer nor the SDK, and only the adaptation layer reaches the SDK, so
 *   those two layers each state the callers they accept — and the SDK, which the tree lists as
 *   read-only, is held closed against direct writes.
 *
 * Each was verified against the trees it governs, except where noted: `YX_CommonLib` and
 * `YX_framework_libs` are the markers for the application matrix (both stand in every copy of
 * it, including the one inside the AOSP tree, whose missing `YX_SDK` is why the SDK layer is
 * declared and simply never matches there), the MCU architecture's own three source directories
 * are its markers, standing in every tree that carries it, and the firmware table is stated
 * from its document alone — no checkout of that tree was on the machine it was written on.
 * @module @deepseek-ai/dsh-yxspec-arch-gate/standards
 */

import type { ArchProfile } from './index.ts'

/** The layer names the车机 application matrix orders, as its framework document gives them. */
const APPLICATION_MATRIX: ArchProfile = {
  id: 'yx-os-app',
  detect: { markers: ['YX_CommonLib', 'YX_framework_libs'] },
  layers: [
    {
      name: 'app',
      rank: 1,
      paths: [
        'YX_AVMApp',
        'YX_AdapterApp',
        'YX_AirApp',
        'YX_BluetoothApp',
        'YX_CarSettingApp',
        'YX_DVRApp',
        'YX_FactoryApp',
        'YX_FotaApp',
        'YX_LauncherApp',
        'YX_MusicApp',
        'YX_PictureApp',
        'YX_RadioApp',
        'YX_SystemSettingApp',
        'YX_SystemUIApp',
        'YX_VideoApp',
      ],
    },
    { name: 'workcenter', rank: 2, paths: ['YX_WorkCenter'] },
    { name: 'common', rank: 3, paths: ['YX_CommonLib'] },
    { name: 'sdk', rank: 4, paths: ['YX_SDK'] },
    { name: 'framework-libs', rank: 5, paths: ['YX_framework_libs'] },
  ],
}

/**
 * The project's MCU architecture: the application layer down to the SDK tier beneath it.
 *
 * One architecture rather than one tree's layout — the project states it once, here, and every
 * MCU tree that carries the layering is governed by it: the coprocessor application tree and
 * its boot tree are two such trees, each recognized at its own root. A change to the
 * architecture is a change to this table.
 */
const MCU: ArchProfile = {
  id: 'yx-os-mcu',
  detect: { markers: ['source/app', 'source/dal', 'source/hal'] },
  layers: [
    { name: 'app', rank: 1, paths: ['source/app'] },
    // The tiers are the architecture's own: the application layer is the only ordinary
    // development territory, the board and interface layers are controlled, and the SDK
    // beneath them is replaced whole rather than edited.
    { name: 'dal', rank: 2, paths: ['source/dal'], freeze: 'review' },
    { name: 'hal', rank: 3, paths: ['source/hal'], freeze: 'review' },
    // The interface layer is where chip SDK headers stop appearing: above it no source
    // reaches the SDK, which is what `onlyFrom` states here.
    { name: 'aclib', rank: 4, paths: ['source/hal/aclib'], freeze: 'closed', onlyFrom: ['dal', 'hal'] },
  ],
}

/**
 * The project's firmware architecture: the C engineering tree its coding rules are written for.
 *
 * Six layers, each one below the last, with two of the project's own restrictions on top of the
 * direction. The adaptation layer under `al/c` is the only place chip SDK headers appear — the
 * business modules may not reach it or the SDK at all, and nothing but that adaptation layer
 * reaches the SDK — so `onlyFrom` states the callers each of those two layers accepts. The SDK
 * itself is the tree's read-only directory, held closed against direct writes.
 *
 * This table is read out of the project's coding-rules §1, which is the single source for the
 * C engineering rules. No checkout of this architecture was on the machine this table was
 * written on, so it is stated from the document alone and has not been checked against a tree
 * the way the other two have; a tree that holds its markers is governed by it regardless.
 */
const FIRMWARE: ArchProfile = {
  id: 'yx-os-app-src',
  detect: { markers: ['osdrv', 'al/api', 'al/c'] },
  layers: [
    { name: 'app', rank: 1, paths: ['app'] },
    { name: 'features', rank: 2, paths: ['features'] },
    { name: 'common', rank: 3, paths: ['common'] },
    { name: 'al/api', rank: 4, paths: ['al/api'] },
    { name: 'al/c', rank: 5, paths: ['al/c'], onlyFrom: ['app', 'common', 'al/api'] },
    { name: 'osdrv', rank: 6, paths: ['osdrv'], onlyFrom: ['al/c'], freeze: 'closed' },
  ],
}

/**
 * The standards in force, absent a deployment's own.
 *
 * A deployment that declares `profiles` replaces these wholesale, which is how a project of a
 * different architecture is governed: the tables here answer for the projects they were read
 * out of, and a tree that holds none of their markers is not judged by any of them.
 */
export const ARCH_STANDARDS: readonly ArchProfile[] = [APPLICATION_MATRIX, MCU, FIRMWARE]
