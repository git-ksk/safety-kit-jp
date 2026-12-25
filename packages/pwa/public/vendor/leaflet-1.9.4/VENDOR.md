# Vendored Leaflet (development-only basemap)

- Version: Leaflet 1.9.4, pinned. Do not load from a CDN.
- Source: npm package `leaflet@1.9.4`
  (tarball SHA-1 `23fae724e282fa25745aff82ca4d394748db7d8d`, verified
  against the registry `dist.shasum` on 2026-12-25).
- License: BSD-2-Clause; see `LICENSE` in this directory.
- Contents: unmodified `dist/leaflet.js`, `dist/leaflet.css`, and
  `dist/images/` from the tarball. No local patches; if a patch ever
  becomes necessary, record it here instead of editing silently.
- Scope: development build only. The shelters-only (published) build
  deletes this directory (see `scripts/build.mjs`); the published
  PWA ships no basemap UI, assets, or tile requests.
- Update: download the new pinned tarball, verify its registry
  shasum, replace the files wholesale, update this note and the
  version assertions in `packages/pwa/test/basemap.test.mjs`.
