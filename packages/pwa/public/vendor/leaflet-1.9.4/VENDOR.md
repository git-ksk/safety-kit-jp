# Vendored Leaflet (optional basemap)

- Version: Leaflet 1.9.4, pinned. Do not load from a CDN.
- Source: npm package `leaflet@1.9.4`
  (tarball SHA-1 `23fae724e282fa25745aff82ca4d394748db7d8d`, verified
  against the registry `dist.shasum` on 2026-12-25).
- Independently verified the pinned tarball against both its SHA-1 and
  registry SHA-512 integrity; all eight vendored files (JS, CSS, five images,
  LICENSE) matched its bytes. The official [download page](https://leafletjs.com/download.html)
  SRI SHA-256 hashes also match JS (`20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=`)
  and CSS (`p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=`).
  The regression test pins all eight SHA-256 digests.
- License: BSD-2-Clause; see `LICENSE` in this directory.
- Contents: unmodified `dist/leaflet.js`, `dist/leaflet.css`, and
  `dist/images/` from the tarball. No local patches; if a patch ever
  becomes necessary, record it here instead of editing silently.
- Scope: the full build and the shelters-only basemap build include these
  local files. Neither downloads Leaflet from a CDN or uses its tile
  layer; validated tiles from explicit, bounded user operations are
  placed using its image overlays.
- Update: download the new pinned tarball, verify its registry
  shasum, replace the files wholesale, update this note and the
  version assertions in `packages/pwa/test/basemap.test.mjs`.
