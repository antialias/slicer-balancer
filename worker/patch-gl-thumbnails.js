#!/usr/bin/env node
// Byte-patch the OrcaSlicer 2.4.1 AppImage binary so the CLI's thumbnail stage works headless.
// X1C "skip objects" requires the sliced 3MF to carry Metadata/top_N.png + pick_N.png (the LCD's
// tap-to-skip object map); the CLI renders them via glfw/OpenGL under Xvfb (see start-with-xvfb.sh)
// but two upstream bugs crash/disable that path on Linux. Both persist on Orca master (checked
// 2026-07-09), so a version bump would NOT remove the need for this:
//
// 1) src/OrcaSlicer.cpp passes the GLFW *library* version (from glfwGetVersion, 3.4 since the
//    bundled glfw moved past 3.3) as the requested *OpenGL context* version — and OpenGL 3.4 does
//    not exist, so glfwCreateWindow fails ("Invalid OpenGL version 3.4") and every plate PNG is
//    silently skipped. Fix: patch the compiled glfwGetVersion to report 3.3 — an OpenGL version
//    that exists. The value is otherwise only logged.
//
// 2) src/slic3r/GUI/GLModel.cpp init_from(indexed_triangle_set) reads
//    wxGetApp().app_config (SoftFever's realistic-mode addition) — but the CLI has no wxApp
//    instance, so wxGetApp() returns *NULL and the `cmpq $0,0x840(%rax)` guard itself segfaults
//    the moment a GL context exists (GLVolumeCollection::load_object_volume → init_from).
//    Fix: replace each of the two 8-byte cmpq instructions with `xor %eax,%eax` + NOPs — xor
//    sets ZF, so the following `je` correctly takes the app_config==nullptr (flat-normals) path,
//    exactly the semantics a CLI run should have. The GLModel::render path is already guarded
//    upstream (`wxApp::GetInstance() != nullptr`), so these two sites are the only landmines.
//
// 3) The CLI's top-view pass calls render_thumbnail_framebuffer(..., Top_Plate, /*for_picking*/false)
//    leaving ban_light at its default false — so the "thumbnail" shader's ban_light uniform is set
//    to FALSE right before the pick pass, and the pick branch never sets it (upstream bug: it
//    receives ban_light=true but only the non-picking branch forwards it to the shader). Result:
//    the pick render — whose per-pixel colors ARE the object ids the printer's tap-to-skip screen
//    hit-tests against — gets lighting applied, corrupting every id. Fix: flip the top call's
//    pushed ban_light immediate 0 -> 1. That both matches Bambu Studio ground truth (its top_1.png
//    is flat, unlit filament color) and leaves the shared shader program's ban_light uniform TRUE
//    when the pick pass runs, making pick colors exact. The pick FBO is single-sampled with blend
//    disabled (for_picking forces multisample=false), so flat colors read back pixel-exact.
//
// 4) The thumbnail fragment shader discards fragments where world_pos.z < 0 (hides below-bed
//    geometry) — but world_pos comes from the volume_world_matrix uniform, which is yet another
//    uniform the pick branch never sets. Picks therefore evaluate the discard against a STALE
//    matrix (the previous top pass's last volume) and silently lose arbitrary bands of object
//    coverage (measured: 40% of the footprint on a real plate). A sliced plate only contains
//    on-bed geometry, so the discard can never legitimately fire in this pipeline — neutralize
//    it in the shader source (plain GLSL text under resources/shaders/{110,140}/).
//
// Marker-keyed like patch-multifilament.js: each byte pattern must occur EXACTLY the expected
// number of times (the cmpq patterns embed the call's rel32 offset, so they are position-unique;
// the push-sequence pattern appears once per ARB/EXT top call site); any miss fails the build
// loudly rather than shipping an image that silently drops thumbnails. Idempotent.
const fs = require("fs");
const path = require("path");
const BIN = process.argv[2] || "/app/squashfs-root/bin/orca-slicer";
const APP_ROOT = path.dirname(path.dirname(BIN));

const hex = (s) => Buffer.from(s.replace(/ /g, ""), "hex");
const buf = fs.readFileSync(BIN);
let touched = false;

function findAll(pat) {
  let i = 0, offs = [];
  while ((i = buf.indexOf(pat, i)) !== -1) { offs.push(i); i++; }
  return offs;
}

function patch(label, oldPat, newPat, at = 0, expect = 1) {
  if (oldPat.length < newPat.length + at) { console.error(`FAIL ${label}: replacement overruns pattern`); process.exit(1); }
  const already = findAll(Buffer.concat([oldPat.slice(0, at), newPat, oldPat.slice(at + newPat.length)]));
  const offs = findAll(oldPat);
  if (offs.length + already.length !== expect) {
    console.error(`FAIL ${label}: want ${expect} occurrence(s) (patched+unpatched), found ${offs.length} unpatched + ${already.length} patched`);
    process.exit(1);
  }
  if (offs.length === 0) { console.log(`SKIP ${label}: already patched (${already.length} site(s))`); return; }
  for (const off of offs) {
    newPat.copy(buf, off + at);
    console.log(`OK ${label}: patched at file offset ${off + at}`);
  }
  touched = true;
}

// (1) glfwGetVersion: `*major=3; *minor=4; *rev=0` with NULL guards, then ret + alignment padding.
//     Patch the minor immediate 4 -> 3.
patch(
  "glfw-version-3.3",
  hex("c7 07 03 00 00 00 48 85 f6 74 06 c7 06 04 00 00 00 48 85 d2 74 06 c7 02 00 00 00 00 c3"),
  hex("c7 06 03 00 00 00"),
  11
);

// (2) GLModel::init_from realistic_mode/smooth_normals guards:
//     call wxGetApp ; cmpq $0,0x840(%rax) ; je <else>  — replace the cmpq with xor %eax,%eax + NOPs.
const XOR_NOPS = hex("31 c0 90 90 90 90 90 90");
patch(
  "glmodel-initfrom-appconfig-A",
  hex("e8 c4 e0 02 00 48 83 b8 40 08 00 00 00 0f 84 b4 00 00 00"),
  XOR_NOPS,
  5
);
patch(
  "glmodel-initfrom-appconfig-B",
  hex("e8 ed df 02 00 48 83 b8 40 08 00 00 00 0f 84 55 04 00 00"),
  XOR_NOPS,
  5
);

// (3) CLI top-thumbnail call sites (ARB + EXT branches): the trailing bool args are literal
//     pushes, right-to-left — push ban_light(0); push for_picking(0); push Top_Plate(9);
//     push Ortho(1); push <ThumbnailsParams copy from the stack>. Flip the ban_light push to 1.
patch(
  "cli-top-thumbnail-ban-light",
  hex("6a 00 6a 00 6a 09 6a 01 ff b4 24 78 02 00 00"),
  hex("01"),
  1,
  2
);

if (touched) fs.writeFileSync(BIN, buf);

// (4) thumbnail fragment shaders: neutralize the world_pos.z discard (stale volume_world_matrix
//     in the pick pass; sliced plates have no below-bed geometry for it to legitimately hide).
const DISCARD = /if \(world_pos\.z < 0\.0\)\s*\n\s*discard;/;
const NEUTRALIZED = "// world_pos.z discard neutralized: the CLI pick pass leaves volume_world_matrix stale (patch-gl-thumbnails.js)";
for (const dir of ["110", "140"]) {
  const f = `${APP_ROOT}/resources/shaders/${dir}/thumbnail.fs`;
  let src = fs.readFileSync(f, "utf8");
  if (!DISCARD.test(src)) {
    if (src.includes(NEUTRALIZED)) { console.log(`SKIP shader ${dir}/thumbnail.fs: already patched`); continue; }
    console.error(`FAIL shader ${dir}/thumbnail.fs: discard pattern not found`);
    process.exit(1);
  }
  fs.writeFileSync(f, src.replace(DISCARD, NEUTRALIZED));
  console.log(`OK shader ${dir}/thumbnail.fs: world_pos discard neutralized`);
}

console.log(`gl-thumbnails patch: ${BIN} ${touched ? "updated" : "unchanged"} OK`);
