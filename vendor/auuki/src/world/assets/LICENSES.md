# CATHILL world assets: sources and licences

Every file in this folder is **CC0 1.0 Universal** (public domain dedication,
https://creativecommons.org/publicdomain/zero/1.0/). No attribution is legally
required; the credits below record provenance and thank the authors.

The files were fetched (2026-11-29) from the zuujis-cc0 GitHub mirrors
(https://github.com/zuujis-cc0), which copy the originals unchanged and list each
file with its upstream URL and SHA-256 in the repository's `MANIFEST.tsv`.
polyhaven.com and ambientcg.com themselves were not reachable from the build
environment. The "Original" column gives the canonical upstream page.

## Textures (`textures/<name>/`)

Each set has the same three files:

- `albedo.jpg`: base colour, sRGB, JPEG q82
- `normal.jpg`: tangent-space normal map, **OpenGL convention (+Y up)** as three.js expects, JPEG q90
- `arm.jpg`: packed linear data, **R = ambient occlusion, G = roughness, B = metalness**
  (glTF/three.js ORM layout: use it as `aoMap`, `roughnessMap` and `metalnessMap`), JPEG q85

What was changed: maps re-encoded as JPEG at the qualities above. Sets marked 512 were
downscaled from 1024 px (Lanczos). For ambientCG sets, `arm.jpg` was built from the
separate AmbientOcclusion / Roughness / Metalness maps: a missing AO map was filled with
white and a missing metalness map with black. Poly Haven sets ship their own `arm` map,
which was used unchanged apart from re-encoding.

| Folder | Size | Original asset | Author | Original | Mirror (repo @ commit) |
|---|---|---|---|---|---|
| grass | 1024 | ambientCG Grass004 | ambientCG (Lennart Demes) | https://ambientcg.com/a/Grass004 | ambientcg-materials-grass @ 17bf05d589 |
| forest_floor | 1024 | Poly Haven forrest_ground_01 | Rob Tuytel | https://polyhaven.com/a/forrest_ground_01 | polyhaven-textures-ground-and-terrain-2 @ 55bd14aa23 |
| rock | 1024 | ambientCG Rock030 | ambientCG (Lennart Demes) | https://ambientcg.com/a/Rock030 | ambientcg-materials-rock-2 @ efd99f3196 |
| scree | 1024 | Poly Haven gray_rocks | Dimitrios Savva | https://polyhaven.com/a/gray_rocks | polyhaven-textures-ground-and-terrain-3 @ 146ba9af3c |
| gravel_edge | 1024 | Poly Haven rock_ground | Rob Tuytel | https://polyhaven.com/a/rock_ground | polyhaven-textures-ground-and-terrain-4 @ 3adff909ed |
| snow | 1024 | Poly Haven snow_02 | Rob Tuytel | https://polyhaven.com/a/snow_02 | polyhaven-textures-ground-and-terrain-5 @ d3b324f366 |
| asphalt | 1024 | Poly Haven asphalt_02 | Rob Tuytel | https://polyhaven.com/a/asphalt_02 | polyhaven-textures-asphalt-and-bitumen @ a6078abb83 |
| facade_apartment | 1024 | ambientCG Facade019A | ambientCG (Lennart Demes) | https://ambientcg.com/a/Facade019A | ambientcg-materials-facade @ ca365488f8 |
| plaster | 512 | Poly Haven plastered_wall | Amal Kumar | https://polyhaven.com/a/plastered_wall | polyhaven-textures-concrete-3 @ 77cbdc6791 |
| wood_siding | 512 | ambientCG WoodSiding007 | ambientCG (Lennart Demes) | https://ambientcg.com/a/WoodSiding007 | ambientcg-materials-wood-siding @ b20ce50a8a |
| stone_wall | 512 | Poly Haven rock_wall_08 | Amal Kumar | https://polyhaven.com/a/rock_wall_08 | polyhaven-textures-stone-3 @ 25c513a021 |
| roof_slate | 512 | ambientCG RoofingTiles003 (no AO map upstream) | ambientCG (Lennart Demes) | https://ambientcg.com/a/RoofingTiles003 | ambientcg-materials-roofing-tiles @ ba81f654dd |
| roof_terracotta | 512 | ambientCG RoofingTiles006 | ambientCG (Lennart Demes) | https://ambientcg.com/a/RoofingTiles006 | ambientcg-materials-roofing-tiles @ ba81f654dd |
| roof_metal | 512 | Poly Haven corrugated_iron_02 | Jenelle van Heerden, Sergej Majboroda | https://polyhaven.com/a/corrugated_iron_02 | polyhaven-textures-metal @ 71e052980d |

Licences: Poly Haven https://polyhaven.com/license (CC0); ambientCG
https://docs.ambientcg.com/license/ (CC0).

## Models (`models/`)

| File | Contents | Author | Original | Mirror (repo @ commit) |
|---|---|---|---|---|
| trees.glb | Pine_5, Pine_4, Pine_2, CommonTree_5, CommonTree_3 from *Stylized Nature MegaKit (Standard)* | Quaternius | https://quaternius.com (also https://opengameart.org/content/stylized-nature-megakit) | opengameart-quaternius-3d-art-2 @ 79e0142705 |
| ground-plants.glb | Grass_Common_Tall, Grass_Wispy_Tall, Flower_3_Group, Flower_4_Group from the same kit | Quaternius | as above | as above |
| bicycle.glb | SquareFrameBicycle from *LowPoly Public Transport* | Quaternius | https://opengameart.org/content/lowpoly-public-transport | opengameart-quaternius-3d-art @ dda1b40070 |
| rider.glb | Mannequin plus the `A_TPose` and `Driving_Loop` clips from *Universal Animation Library (Standard)*, Godot GLB | Quaternius | https://quaternius.com (also https://opengameart.org/content/universal-animation-library) | opengameart-quaternius-3d-art-2 @ 79e0142705 |

The licence text shipped with both Quaternius kits says: "CC0 1.0 Universal (CC0 1.0) Public Domain Dedication".

What was changed:
- **trees.glb / ground-plants.glb**: the separate glTF files were merged into one GLB each, with one
  named root node per model, using glTF-Transform 4.5.1 (merge, unpartition, dedup, prune).
  Textures were downscaled to 512 px (Grass gradient to 128 px, Flowers stretched from 1008x981 to 512x512);
  the bark colour and bark normal maps were converted from PNG to JPEG q85; PNG colour-space metadata was
  removed. Vertex colours were clamped to 0..1 (upstream values reached 1.00016). Geometry is unchanged.
- **bicycle.glb**: converted from OBJ with a custom script. Scaled by 0.358 so the wheels are 0.68 m across,
  moved so the tyres touch y = 0, and flat normals generated. The wheels were re-pivoted to their hubs
  (nodes `FrontWheel` and `BackWheel`, so rotating them about local X spins them). One degenerate triangle
  was dropped. Placeholder material colours were added (upstream used grey everywhere).
- **rider.glb**: every animation except `A_TPose` and `Driving_Loop` was removed, then resampled and pruned.
  The mesh and skeleton are unchanged.
