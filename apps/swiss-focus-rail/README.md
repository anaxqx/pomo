# Swiss Focus Rail

From the repository root, run

```sh
npm ci --ignore-scripts
npm --prefix apps/swiss-focus-rail ci
npm run build:rail
npm start
```

Open [Rail](http://127.0.0.1:4426/rail/). Choose **Link Time Manager** to drive the journey from the Pomo timer. Pausing or resuming that timer pauses or resumes the train. Rail also has its own timer, optional train sound and station chimes, and local journey history.

The public build includes an illustrative Zürich HB → Chur route with real station names and rounded locations. The drawn track, focus times, and approximate distances are for Pomo, and cannot be used for travel planning. Its schematic runs without a map provider. Select **Swiss aerial**, **3D**, then **Follow train** to load swisstopo aerial imagery and public elevation without a key. The aerial layer covers Switzerland. The application and authored schematic use the repository’s AGPL-3.0 license.

The Swiss aerial view credits the [Federal Office of Topography swisstopo](https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices). Terrain tiles are from Mapzen / AWS Open Data. European terrain was produced using Copernicus data and information funded by the European Union (EU-DEM layers). GMTED2010 and SRTM terrain data are courtesy of the U.S. Geological Survey. See the [terrain attribution](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).

To enable optional MapTiler basemaps, add `VITE_MAPTILER_KEY=YOUR_BROWSER_KEY` to `apps/swiss-focus-rail/.env.local`, then rebuild. Use a MapTiler key authorized for your browser origin. Vite includes it in the browser build. Schematic stays the default. Selecting a MapTiler style sends map requests to that provider and its terms apply.

## Add Swiss routes locally

The development build’s 109 Swiss routes were generated from a separate GTFS feed. This source package contains the extractor. To load your own current snapshot, use the [Swiss GTFS documentation](https://opentransportdata.swiss/en/cookbook/timetable-cookbook/gtfs/) to find and download the Static ZIP, then run:

```sh
npm --prefix apps/swiss-focus-rail run extract-gtfs -- /path/to/gtfs.zip
npm run build:rail
```

The extractor writes `apps/swiss-focus-rail/src/data/generated-routes.json` using long-distance services and station-to-station geometry. After rebuilding, imported trips appear alongside the schematic in the route dropdown. Open the dropdown and type a route name to jump to it. The route view credits [Open Data Platform Mobility Switzerland](https://opentransportdata.swiss/). Cite the data source and follow its [terms](https://opentransportdata.swiss/en/terms-of-use/) for any redistribution, including the feed update requirement.
