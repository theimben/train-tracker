import shapefile, math, pickle, time
from pyproj import Transformer
t0=time.time()
tr = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)
r = shapefile.Reader('/tmp/nrgis/network-model/VectorLinks/NetworkLinks')
SNAP = 2.0  # metres: endpoints closer than this are the same node
def key(x, y): return (round(x/SNAP), round(y/SNAP))
nodes = {}            # key -> id
node_xy = []          # id -> (e,n)
adj = {}              # id -> list of (otherId, length, geomIndex, reversed)
geoms = []            # list of [(e,n), ...]
def nid(x, y):
    k = key(x, y)
    if k not in nodes:
        nodes[k] = len(node_xy); node_xy.append((x, y))
    return nodes[k]
kept = 0
for i, sh in enumerate(r.iterShapes()):
    pts = sh.points
    if len(pts) < 2: continue
    parts = list(sh.parts) + [len(pts)]
    for p in range(len(parts)-1):
        seg = pts[parts[p]:parts[p+1]]
        if len(seg) < 2: continue
        a = nid(*seg[0]); b = nid(*seg[-1])
        if a == b and len(seg) < 3: continue
        L = sum(math.dist(seg[j], seg[j+1]) for j in range(len(seg)-1))
        if L <= 0: continue
        gi = len(geoms); geoms.append(seg); kept += 1
        adj.setdefault(a, []).append((b, L, gi, False))
        adj.setdefault(b, []).append((a, L, gi, True))
print(f'links kept {kept}, nodes {len(node_xy)}, {time.time()-t0:.1f}s')
# connectivity: size of largest component
seen=set(); best=0
for s in list(adj):
    if s in seen: continue
    stack=[s]; comp=0; seen.add(s)
    while stack:
        u=stack.pop(); comp+=1
        for v,_,_,_ in adj.get(u,()):
            if v not in seen: seen.add(v); stack.append(v)
    best=max(best,comp)
print('largest connected component:', best, 'of', len(node_xy))
pickle.dump({'node_xy':node_xy,'adj':adj,'geoms':geoms}, open('/tmp/graph.pkl','wb'), 4)
print('saved', f'{time.time()-t0:.1f}s')
