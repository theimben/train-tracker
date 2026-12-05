"""Build data/numbat-links.json from TfL's NUMBAT day-type workbooks.

For every link (one station to the next, one direction) and every hour of the
day, this works out the typical number of people on each train: passengers
on the link that hour divided by trains on the link that hour.

Source: https://crowding.data.tfl.gov.uk/ ("NUMBAT 2025" folder), released
under TfL's open data terms. Download the five NBT25*_Outputs.xlsx files and
run:  python3 scripts/build_numbat_links.py <folder with the xlsx files>
"""
import json
import sys
from pathlib import Path

import openpyxl

DAYS = ["MON", "TWT", "FRI", "SAT", "SUN"]
LINES = {
    "Bakerloo": ["bakerloo"], "Central": ["central"], "District": ["district"],
    "H&C and Circle": ["hammersmith-city", "circle"], "Jubilee": ["jubilee"],
    "Metropolitan": ["metropolitan"], "Northern": ["northern"],
    "Piccadilly": ["piccadilly"], "Victoria": ["victoria"],
    "Waterloo & City": ["waterloo-city"], "DLR": ["dlr"],
    # London Trams are in the files too, but every figure for them is zero.
    "Elizabeth Line": ["elizabeth"],
    "LO Liberty": ["liberty"], "LO Lioness": ["lioness"], "LO Mildmay": ["mildmay"],
    "LO Suffragette": ["suffragette"], "LO Weaver": ["weaver"], "LO Windrush": ["windrush"],
}


def sheet_rows(ws):
    rows = ws.iter_rows(min_row=4, values_only=True)
    for r in rows:
        if r[1]:
            yield r


def main(folder):
    folder = Path(folder)
    links = {}  # "Line|From|To" -> {"d": dir, "o": order, "v": [[24] x 5]}
    for di, day in enumerate(DAYS):
        wb = openpyxl.load_workbook(folder / f"NBT25{day}_Outputs.xlsx", read_only=True)
        sums = {}
        for sheet, slot in (("Link_Loads", 0), ("Link_Frequencies", 1)):
            for r in sheet_rows(wb[sheet]):
                line, d, order, frm, to = r[1], r[2], r[3], r[6], r[9]
                if line not in LINES:
                    continue
                key = f"{line}|{frm}|{to}"
                e = sums.setdefault(key, {"d": d, "o": order, "s": [[0.0] * 24, [0.0] * 24]})
                qs = r[17:17 + 96]  # quarter hours from 05:00 to 05:00 next day
                for q, v in enumerate(qs):
                    hour = (5 + q // 4) % 24
                    e["s"][slot][hour] += float(v or 0)
        wb.close()
        for key, e in sums.items():
            L, F = e["s"]
            per = [round(L[h] / F[h]) if F[h] >= 1 else None for h in range(24)]
            out = links.setdefault(key, {"d": e["d"], "o": e["o"], "v": [None] * 5})
            out["v"][di] = per
        print(day, len(sums), file=sys.stderr)

    data = {
        "source": "TfL NUMBAT 2025 (Link_Loads / Link_Frequencies), typical autumn 2025 weekday/weekend",
        "days": DAYS,
        "lines": LINES,
        "links": [
            [k.split("|")[0], k.split("|")[1], k.split("|")[2], v["d"], v["v"]]
            for k, v in sorted(links.items(), key=lambda kv: (kv[0].split("|")[0], kv[1]["d"], kv[1]["o"]))
        ],
    }
    out = Path(__file__).resolve().parent.parent / "data" / "numbat-links.json"
    out.write_text(json.dumps(data, separators=(",", ":")))
    print(out, out.stat().st_size, len(data["links"]), file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else ".")
