"""Builds data/track-network.json for the train tracker.

Source: Network Rail's Infrastructure Network Model (VectorLinks), published
under the Open Government Licence at github.com/openraildata/network-rail-gis.

Output: the rail network as a routing graph in WGS84 - nodes, links with
simplified geometry, and each TIPLOC snapped to its nearest node - so the app
can route a train along the actual track between two reporting points.
"""
import shapefile, math, json, pickle, sys
from pyproj import Transformer

SNAP_M = 2.0      # endpoints this close are one node
SIMPLIFY_M = 10.0 # geometry tolerance
MAX_SNAP_M = 1500 # furthest a location may sit from the network

def rdp(pts, eps):
    if len(pts) < 3: return pts
    keep=[False]*len(pts); keep[0]=keep[-1]=True; stack=[(0,len(pts)-1)]
    while stack:
        a,b = stack.pop()
        if b<=a+1: continue
        (x1,y1),(x2,y2)=pts[a],pts[b]; dx,dy=x2-x1,y2-y1; den=math.hypot(dx,dy)
        best=0; bi=-1
        for i in range(a+1,b):
            x,y=pts[i]
            d = abs(dy*x-dx*y+x2*y1-y2*x1)/den if den else math.dist((x,y),(x1,y1))
            if d>best: best=d; bi=i
        if best>eps and bi>0: keep[bi]=True; stack.append((a,bi)); stack.append((bi,b))
    return [p for p,k in zip(pts,keep) if k]

G = pickle.load(open('/tmp/graph.pkl','rb'))
node_xy, adj, geoms = G['node_xy'], G['adj'], G['geoms']
to_wgs = Transformer.from_crs("EPSG:27700","EPSG:4326", always_xy=True)
to_os  = Transformer.from_crs("EPSG:4326","EPSG:27700", always_xy=True)

# one entry per link (adj holds each twice)
links=[]; seen=set()
for u, lst in adj.items():
    for v,L,gi,rev in lst:
        if gi in seen: continue
        seen.add(gi)
        a,b = (v,u) if rev else (u,v)
        pts = rdp(geoms[gi], SIMPLIFY_M)
        flat=[]
        for x,y in pts:
            lon,lat = to_wgs.transform(x,y)
            flat.append(round(lat,5)); flat.append(round(lon,5))
        links.append([a,b,round(L),flat])

nodes=[]
for x,y in node_xy:
    lon,lat = to_wgs.transform(x,y)
    nodes.append([round(lat,5), round(lon,5)])

# snap every known location to its nearest node
loc = json.load(open('/home/claude/train-tracker/data/locations.json'))
CELL=1000; grid={}
for i,(x,y) in enumerate(node_xy): grid.setdefault((int(x//CELL),int(y//CELL)),[]).append(i)
def snap(e,n,maxd=MAX_SNAP_M):
    best=None; bd=maxd*maxd; cx,cy=int(e//CELL),int(n//CELL); rng=int(maxd//CELL)+1
    for dx in range(-rng,rng+1):
        for dy in range(-rng,rng+1):
            for i in grid.get((cx+dx,cy+dy),()):
                x,y=node_xy[i]; d=(x-e)**2+(y-n)**2
                if d<bd: bd=d; best=i
    return best
out={}
far=0
for scheme in ('tiploc','stanox'):
    m={}
    for code,(name,lat,lon) in loc[scheme].items():
        e,n = to_os.transform(lon,lat)
        i = snap(e,n)
        if i is None: far+=1; continue
        m[code]=i
    out[scheme]=m
    print(f'{scheme}: {len(m)} of {len(loc[scheme])} snapped to the network')
print('not near any track:', far)

doc={'_source':'Network Rail Infrastructure Network Model (VectorLinks), OGL, via github.com/openraildata/network-rail-gis',
     'nodes':nodes,'links':links,'snap':out}
json.dump(doc, open('/home/claude/train-tracker/data/track-network.json','w'), separators=(',',':'))
print('nodes',len(nodes),'links',len(links),'points',sum(len(l[3])//2 for l in links))
