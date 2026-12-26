# River Pulse

Browser-based particle simulation of riverbank erosion and river deposition,
from the 6 m stream table to the 3 km valley floor. Sister tool of the
[Debris Flow Simulator](https://dennishaus.github.io/debris-flow-simulator/).

Open it at **https://dennishaus.github.io/riverpulse/**

An exploratory design and research interface. It is not calibrated for any site
and must not be used for engineering design, flood protection or hazard
assessment.

## What it does

- Water runs on a grid (shallow-water equations). Sediment moves as particles:
  each one is a volume parcel that is picked up, carried and dropped again.
- Banks retreat when the shear stress at their foot exceeds what grains, cohesion
  and roots can hold. Failed material lands at the foot of the bank and has to be
  carried away by the river.
- Situations: stream table, stream, river reach, trained river, braided valley,
  the Kander in Kandersteg, or an imported terrain (STL, PLY, OBJ, ASC, XYZ).
  All dimensions of the parametric reaches can be changed.
- Interventions can be drawn into the running river: revetment, sleeping
  (buried) reinforcement, removal of protection, groyne, rock, dead wood, bed
  sill, dike, new channel, gravel deposit, willows.
- Any Swiss river up to 5 km: draw an outline on the national map. Terrain,
  surveyed riverbed, bank protection, discharge and floods are loaded live.
- Geometry as intervention: blocks, piers, ramps or STL, OBJ, PLY and 3DM files,
  as solid body, loose material or excavation.
- Cells down to 0.1 m, at most 1.6 million of them.
- Perspective or orthographic top view; the terrain can be hidden to show the
  flows only.
- Film (WebM, PNG sequence) of 3D view and section with transparent background.
- Export for Rhino (3DM, OBJ, on request in LV95) and 3D printing (closed STL).
- Output: erosion/deposition map, origin of the sediment (bed or bank),
  cross-section, sediment balance, reach of the water, history.

## Physical model

| Process | Approach |
| --- | --- |
| Flow | 2D shallow-water equations, staggered grid, momentum-conserving advection (Stelling & Duinmeijer 2003), lateral mixing 0.4 u\*h |
| Roughness | Strickler, n = d^(1/6) / 21.1, more in vegetation |
| Threshold of motion | Shields number 0.0495, corrected for bed slope (Soulsby 1997) |
| Transport, d ≥ 2 mm | Wong & Parker (2006), corrected Meyer-Peter & Müller (1948) |
| Transport, d < 2 mm | Engelund & Hansen (1967) |
| Pick-up and settling | Step length 100 d (Einstein 1950), at least two cells; longer for suspended sand |
| Grain velocity | Lajeunesse, Malverti & Charru (2010) |
| Bends | Spiral flow from streamline curvature, A = 2/κ² (1 − √g/κC) |
| Side slope | Talmon, Struiksma & van Mierlo (1995); extra cell-to-cell exchange, see Baar et al. (2019) |
| Banks | Lateral retreat with the same pick-up law at 75 % of the bed shear stress, plus slope failure with separate wet and dry angles. The slope-related parts follow the approaches compared by Vonwiller, Vetsch & Boes (2018, VAW ETH Zurich) |
| Time | Morphological acceleration factor on all bed changes |

The bank threshold (0.85 × critical Shields number), the root factor and the bank
shear share of 75 % are assumptions. One grain size only; no armour layer, wash
load, groundwater, undercut banks or scour below structures. Bank retreat depends
on the cell size. The presets are plausible values, not measurements; this also
applies to discharge and grain size of the Kander example.

## Design strategies

The strategies D1, D3, D4 and E1–E4 take their names from the process spaces
*Riverbeds and Currents* and *Dynamic River Landscapes* in Prominski, Stokman,
Zeller, Stimberg & Voermanek, *Fluss.Raum.Entwerfen / River.Space.Design*
(Birkhäuser). How they become groynes, openings and channels of a certain size is
an interpretation made for this tool.

## Data for Swiss rivers

| What | Source | If missing |
| --- | --- | --- |
| Terrain | swissALTI3D 0.5 m / 2 m, swisstopo | – |
| River line | swissTLM3D, swisstopo | – |
| Riverbed | cross-sections of the FOEN river survey, `data.bafu.admin.ch/api` | depth from mean discharge, slope and width |
| Mean and present discharge | nearest FOEN station on the same river, scaled by catchment area | FOEN model of mean discharge, else 30 l/s per km² |
| HQ2 – HQ100 | Gumbel fit (L-moments) to the yearly peaks of that station, scaled by area^0.75. Own calculation, not the official FOEN statistics | HQ100 = 5 · area^(2/3), rough |
| Bank protection | riprap in the survey, else FOEN eco-morphology | none |
| Grain size | not available: size that gives a Shields number of 0.08 at HQ2 | – |

The surveyed depth below the water level is subtracted from the terrain model,
which shows the water surface on the day of the flight.

## Tests

```
npm install
node --test tests/sim.test.mjs
```

| Test | Result |
| --- | --- |
| Uniform flow, 150 m³/s | depth 1.298 m, Manning–Strickler 1.299 m |
| Sediment carried by the particles | within 1 % of the Wong & Parker capacity |
| Sediment volume, all scales | conserved, relative error below 1e-8 |
| Bend | outer side erodes, inner side builds up |
| Banks | revetments hold; 15 Pa cohesion cuts the loss from 12 600 to 4 100 m³ |
| No sediment from upstream | the bed cuts down |
| Free outline | 91 of 90 m³/s leave at the outlet |
| Placed geometry | solid stays, loose gravel is carried away |
| STL for printing | closed solid |
| 930 000 cells of 0.1 m | stable, about 50 ms per step |

These tests check the equations and the volume balance. They do not compare the
model with a measured river.

## Files

| File | Content |
| --- | --- |
| `src/sim.js` | physics, no dependencies, also runs in Node |
| `src/scenes.js` | presets, reach geometry, design strategies |
| `src/worker.js` | runs the physics outside the interface thread |
| `src/swiss.js`, `src/map.js` | Swiss data and the map window |
| `src/terrain.js` | terrain import |
| `src/models.js` | placed geometry, 3DM, OBJ and STL |
| `src/capture.js` | film and images |
| `src/view.js`, `src/app.js` | 3D view, interface |
| `example/kandersteg-grid.*` | 5 m height grid from the Debris Flow Simulator |
| `vendor/` | three.js r160 (MIT licence) |

Loaded on demand from jsDelivr: geotiff.js for Swiss terrain, rhino3dm for 3DM files.

## Run locally

```
python3 -m http.server
```

Then open http://localhost:8000. There is no build step.

---

Authorship: Dennis Häusler, Institute for Landscape and Urban Studies, ETH Zurich, 2026
Contact: haeusler@arch.ethz.ch
Copyright: ETH Zurich

This is an intermediate beta version, which is not published yet.
