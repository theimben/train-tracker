# How data/track-network.json was built

It is Network Rail's Infrastructure Network Model (the VectorLinks dataset)
turned into a routing graph, so the app can move a train along the real track
between two reporting points instead of in a straight line.

The file is already built and ships with the app. You only need to rebuild it
if Network Rail publishes new track geometry - they do so every few months,
and the shape of the network rarely changes.

To rebuild (needs Python, not just Node):

    git clone --depth 1 https://github.com/openraildata/network-rail-gis.git
    pip install pyshp pyproj
    python scripts/build_graph.py      # reads the shapefile, writes /tmp/graph.pkl
    python scripts/build_network.py    # writes data/track-network.json

build_graph.py joins track sections whose ends are within 2 m into one node.
build_network.py simplifies each section to 10 m accuracy, converts it from
OS National Grid to latitude and longitude, and snaps every TIPLOC and STANOX
in data/locations.json to its nearest node - so run build-locations first.

The data is published under the Open Government Licence.
