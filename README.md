# UK Train Tracker (prototype)

A live map of Great Britain with a railway overlay, showing trains moving in close to real time.
Data comes from the [Rail Data Marketplace](https://raildata.org.uk). Two feeds are supported:

| Feed | Marketplace product | Notes |
|---|---|---|
| **Darwin** | Darwin Real Time Train Information (Push) | Open, instant signup. Forecasts and actual times at calling and passing points. Use the topic whose name ends in **-JSON**. |
| **Train Movements (TRUST)** | NWR Train Movements | Needs approval. Every reporting point on the network, freight included. |

The app picks the feed from the topic name in `.env` - a topic containing "darwin"
uses Darwin, anything else uses Train Movements. Set `FEED=darwin` or `FEED=trust`
to override.

## Quickest start (Windows)

1. Unzip this folder somewhere, e.g. your Desktop.
2. Double-click **start-demo.cmd**.
3. Wait. The first run installs things for about a minute, then your browser
   opens with the map.

Keep the black window open while you use the map. Close it to stop.

If Windows shows a blue "Windows protected your PC" box, click **More info**,
then **Run anyway** - that appears for any downloaded script.

If nothing happens, you need Node.js: get the LTS version from https://nodejs.org,
install it, then double-click start-demo.cmd again.

The demo shows about 70 made-up trains on real routes at 5x speed, so you can see
how it all looks before signing up for anything.

### If you prefer the command line

```
npm install
npm run demo
```

Then open http://localhost:3000.

## Going live

1. **Subscribe on the Rail Data Marketplace** to either *Darwin Real Time Train
   Information (Push)* or *NWR Train Movements*. Both are free; Darwin is instant,
   Train Movements needs approval. For Darwin pick the **JSON** topic, not the XML one.
   The subscription's Pub/Sub tab shows a bootstrap server, topic, consumer key,
   consumer secret and consumer group.
2. **Double-click `setup-credentials.cmd`** and paste in those five values when asked.
   (It writes the `.env` file for you. You can also copy `.env.example` to `.env` by hand.)
3. **Build the location lookup.** The feed reports locations as STANOX codes with
   no coordinates, so the map needs `data/locations.json`.
   - On the marketplace, subscribe to **BPLAN Geography** (same account, also free)
     and download its file. It is named something like `PIF20260710570710068.txt`.
   - **Double-click `build-locations.cmd`.** It looks in Downloads, Desktop and
     Documents, finds the file and builds the lookup. If it cannot find it, it asks
     you to paste the path.

   Alternatively, from the command line:
   `npm run build-locations -- --bplan path\to\PIF...txt`

   BPLAN is the best source because it covers junctions and other timing points,
   not just stations. CORPUS + NaPTAN also work - see the comment at the top of
   `scripts/build-locations.js`.
4. Double-click **start-live.cmd** (or run `npm start`), and the map opens with real trains.

The server logs a status line every minute. If "unknown locations" keeps climbing, those trains are
reporting at STANOX codes your lookup doesn't cover yet. Adding BPLAN usually fixes that.

## How it works

```
Rail Data Marketplace (Kafka)          server.js (Node)                         Browser
┌─────────────────────────┐   ┌──────────────────────────────────┐   ┌───────────────────────────┐
│ Network Rail            │──▶│ src/kafka.js   consume topic     │   │ Leaflet map                │
│ Train Movements (TRUST) │   │ src/trust.js   parse, fix times  │   │  + CARTO base tiles        │
└─────────────────────────┘   │ src/trains.js  state per train   │──▶│  + OpenRailwayMap overlay  │
  data/locations.json ───────▶│   STANOX → lat/lon               │ WS│ public/app.js              │
  (built once from BPLAN /    │ WebSocket /ws: snapshot, then    │   │  animates each train from  │
   CORPUS + NaPTAN)           │   changes every second           │   │  last report → next report │
                              └──────────────────────────────────┘   └───────────────────────────┘
```

- When a train **departs** a reporting point, TRUST tells us the next reporting point and the
  scheduled running time to it. The browser moves the train along that segment over that time,
  stopping just short of the next point until the train actually reports there.
- When a train **arrives**, it sits at that location.
- TRUST timestamps are UK local time written as if they were UTC (so they're an hour ahead in summer).
  `src/trust.js` corrects this, using the message's queue timestamp to settle the repeated
  hour when the clocks go back.
- Trains are coloured by lateness. Filter by type (from the headcode's first digit) or operator,
  or search for a headcode.

## How trains follow the track

`data/track-network.json` holds Network Rail's track geometry as a routing graph.
When a train reports leaving one place for another, the server finds the shortest
path through the actual track between them and sends that line to the map, which
walks the train along it. Where no route can be found the train falls back to a
straight line, as before.

## Known limits of this first version

- On Darwin, a train only appears once it has an actual time somewhere, so the map
  fills over a few minutes rather than all at once.
- TRUST doesn't report everywhere, and its times are rounded to the minute. Some trains will pause
  or jump.
- Destinations and calling points aren't shown yet (they need the timetable or Darwin).
- RDM gives one consumer group per subscription. Running two copies of the server against it
  splits the feed between them.
- The map tiles come from public CARTO and OpenRailwayMap servers, which are fine for personal use.
  Anything public-facing should use your own tile hosting or a paid tile provider.

## Next steps

1. **Show destination and calling points** in the train details panel.
2. **Add the Train Describer (TD) feed** for one area (e.g. London) to get berth-by-berth movement.
4. **Hosting** is set up - see [DEPLOY.md](DEPLOY.md).

## Running it online

See [DEPLOY.md](DEPLOY.md). It runs on a free Oracle Cloud VM, as a service that
starts on boot and updates itself when you push to this repo. There are notes on
the Cloudflare Containers route in [docs/cloudflare.md](docs/cloudflare.md),
which needs a paid plan.

## A note on the .cmd and .cjs files

Run the **.cmd** files in the main folder. The **.cjs** files inside `scripts`
are the code those launchers run - don't open them directly.

## Files

| File | What it does |
|---|---|
| `server.js` | HTTP + WebSocket server; starts the Kafka consumer or the demo |
| `src/kafka.js` | Rail Data Marketplace Kafka consumer (kafkajs, SASL/SSL) |
| `src/trust.js` | Train Movements parsing, timestamp correction, headcode helpers |
| `src/trains.js` | Train state and positioning from Train Movements |
| `src/darwin.js` | Darwin envelope and payload parsing, Darwin time handling |
| `src/darwin-trains.js` | Train state and positioning from Darwin |
| `src/track.js` | Routes a train along the real track between two places |
| `data/track-network.json` | The rail network as a routing graph (see scripts/README-track-network.md) |
| `src/demo.js` | Simulated trains for demo mode |
| `src/locations.js` | Loads the STANOX lookup and operator names |
| `scripts/build-locations.cjs` | Builds `data/locations.json` from BPLAN / CORPUS / NaPTAN |
| `data/toc-codes.json` | Operator names by TRUST `toc_id` (edit freely) |
| `public/` | The map (Leaflet), served by the server |
| `start-demo.cmd` | Double-click to run the demo on Windows |
| `start-live.cmd` | Double-click to run with live data, once set up |
| `setup-credentials.cmd` | Double-click to enter your marketplace credentials |
| `build-locations.cmd` | Double-click to build the location lookup from BPLAN |

## Stats and what is kept

Every five minutes the server takes a reading of the network. `data/state/stats.json` holds the last week of
readings; `data/state/trends.json` holds one entry per day for three years (national figures by hour, every
operator, every London line, reasons for delay), which is what the stats page compares today against. Trains on the
map are saved too, so a restart doesn't empty it. `data/state/` is not in git: back it up if the record matters.
