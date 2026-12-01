// Demo mode: generates fake TRUST messages in the same JSON shape as the real
// feed, so the whole pipeline (parser -> store -> WebSocket -> map) can be run
// without Rail Data Marketplace credentials.
//
// Locations use made-up STANOX codes ("D001"...) with real station coordinates.

const { epochToTrustTime } = require('./trust');

const STATIONS = {
  KGX: ['London Kings Cross', 51.5308, -0.1238], FPK: ['Finsbury Park', 51.5643, -0.1065],
  SVG: ['Stevenage', 51.9017, -0.2072], HIT: ['Hitchin', 51.9533, -0.2633],
  PBO: ['Peterborough', 52.5747, -0.2502], GRA: ['Grantham', 52.9065, -0.6426],
  NNG: ['Newark North Gate', 53.0819, -0.7999], RET: ['Retford', 53.315, -0.9479],
  DON: ['Doncaster', 53.5222, -1.1397], YRK: ['York', 53.958, -1.0932],
  EUS: ['London Euston', 51.5282, -0.1337], WFJ: ['Watford Junction', 51.6636, -0.3963],
  MKC: ['Milton Keynes Central', 52.0343, -0.7741], RUG: ['Rugby', 52.379, -1.2504],
  COV: ['Coventry', 52.4007, -1.5135], BHI: ['Birmingham International', 52.4508, -1.7258],
  BHM: ['Birmingham New Street', 52.4778, -1.899], NUN: ['Nuneaton', 52.5263, -1.4639],
  STA: ['Stafford', 52.804, -2.1221], CRE: ['Crewe', 53.0896, -2.433],
  WBQ: ['Warrington Bank Quay', 53.3864, -2.6024], WGN: ['Wigan North Western', 53.5435, -2.6334],
  PRE: ['Preston', 53.7566, -2.7076],
  PAD: ['London Paddington', 51.5154, -0.1755], SLO: ['Slough', 51.5119, -0.5915],
  RDG: ['Reading', 51.4588, -0.9719], DID: ['Didcot Parkway', 51.611, -1.2428],
  SWI: ['Swindon', 51.5655, -1.7854], CPM: ['Chippenham', 51.4625, -2.1155],
  BTH: ['Bath Spa', 51.3776, -2.357], BRI: ['Bristol Temple Meads', 51.4491, -2.5813],
  VIC: ['London Victoria', 51.4952, -0.1441], CLJ: ['Clapham Junction', 51.4643, -0.1704],
  ECR: ['East Croydon', 51.3755, -0.0927], GTW: ['Gatwick Airport', 51.1564, -0.161],
  HHE: ['Haywards Heath', 51.0053, -0.105], BTN: ['Brighton', 50.829, -0.141],
  STP: ['London St Pancras', 51.532, -0.127], LUT: ['Luton', 51.8823, -0.414],
  BDM: ['Bedford', 52.1362, -0.4795], WEL: ['Wellingborough', 52.3038, -0.6764],
  KET: ['Kettering', 52.3933, -0.7317], MHR: ['Market Harborough', 52.4797, -0.9095],
  LEI: ['Leicester', 52.6315, -1.1253],
  WAT: ['London Waterloo', 51.5031, -0.1132], WOK: ['Woking', 51.3185, -0.557],
  BSK: ['Basingstoke', 51.2682, -1.0873], WIN: ['Winchester', 51.0672, -1.3197],
  SOU: ['Southampton Central', 50.9075, -1.4137],
  FST: ['London Fenchurch Street', 51.5115, -0.0789], UPM: ['Upminster', 51.559, 0.2509],
  BSO: ['Basildon', 51.5681, 0.457], SOC: ['Southend Central', 51.5372, 0.7116],
  FLX: ['Felixstowe', 51.967, 1.3507], IPS: ['Ipswich', 52.0507, 1.1445],
  SMK: ['Stowmarket', 52.1897, 1.0003], BSE: ['Bury St Edmunds', 52.2537, 0.7134],
  ELY: ['Ely', 52.3913, 0.2667], MCH: ['March', 52.56, 0.0911],
  MCV: ['Manchester Victoria', 53.4874, -2.2427], SYB: ['Stalybridge', 53.4846, -2.0627],
  HUD: ['Huddersfield', 53.6485, -1.7845], DEW: ['Dewsbury', 53.6921, -1.6331],
  LDS: ['Leeds', 53.7953, -1.5476],
  EDB: ['Edinburgh Waverley', 55.9521, -3.1893], LIN: ['Linlithgow', 55.9765, -3.596],
  FKK: ['Falkirk High', 55.992, -3.7925], CRO: ['Croy', 55.9557, -4.036],
  GLQ: ['Glasgow Queen Street', 55.8623, -4.2511],
};

// [stations, toc sector code, headcode prefix, speed km/h, trains each way]
const ROUTES = [
  [['KGX', 'FPK', 'SVG', 'HIT', 'PBO', 'GRA', 'NNG', 'RET', 'DON', 'YRK'], '61', '1', 150, 4],
  [['EUS', 'WFJ', 'MKC', 'RUG', 'COV', 'BHI', 'BHM'], '65', '1', 140, 3],
  [['EUS', 'WFJ', 'MKC', 'RUG', 'NUN', 'STA', 'CRE', 'WBQ', 'WGN', 'PRE'], '65', '1', 150, 3],
  [['PAD', 'SLO', 'RDG', 'DID', 'SWI', 'CPM', 'BTH', 'BRI'], '25', '1', 140, 4],
  [['VIC', 'CLJ', 'ECR', 'GTW', 'HHE', 'BTN'], '88', '1', 100, 4],
  [['STP', 'LUT', 'BDM', 'WEL', 'KET', 'MHR', 'LEI'], '28', '1', 130, 3],
  [['WAT', 'WOK', 'BSK', 'WIN', 'SOU'], '84', '1', 120, 3],
  [['FST', 'UPM', 'BSO', 'SOC'], '79', '2', 80, 3],
  [['MCV', 'SYB', 'HUD', 'DEW', 'LDS'], '20', '1', 100, 3],
  [['EDB', 'LIN', 'FKK', 'CRO', 'GLQ'], '60', '1', 110, 3],
  [['FLX', 'IPS', 'SMK', 'BSE', 'ELY', 'MCH', 'PBO'], '09', '4', 70, 3],
];

function km(a, b) {
  const R = 6371, toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR, dLon = (b[2] - a[2]) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function demoLocations() {
  const map = new Map();
  const codes = {};
  Object.keys(STATIONS).forEach((crs, i) => {
    const stanox = 'D' + String(i + 1).padStart(3, '0');
    codes[crs] = stanox;
    const [name, lat, lon] = STATIONS[crs];
    map.set(stanox, { name, lat, lon });
  });
  return { map, codes };
}

function startDemo(emit, { speed = 1, codes }) {
  const rand = (a, b) => a + Math.random() * (b - a);
  let seq = 0;
  const day = String(new Date().getDate()).padStart(2, '0');

  const send = (type, body) => {
    const now = Date.now();
    // Wrap as a JSON array string, like a real feed record.
    emit(JSON.stringify([{
      header: { msg_type: type, source_system_id: 'DEMO', msg_queue_timestamp: String(now) },
      body,
    }]));
  };

  function runTrain(stations, toc, prefix, kmh, startIndex, startFraction) {
    const headcode = prefix + String.fromCharCode(65 + Math.floor(Math.random() * 26)) + String(10 + (seq++ % 90));
    const trainId = '72' + headcode + 'MV' + day;
    const delayBase = Math.random() < 0.7 ? 0 : Math.floor(rand(1, 20));
    let delay = delayBase;
    const trustNow = () => String(epochToTrustTime(Date.now()));

    send('0001', {
      train_id: trainId, toc_id: toc, train_uid: 'D' + String(seq).padStart(5, '0'),
      sched_origin_stanox: codes[stations[0]], origin_dep_timestamp: trustNow(),
    });

    const step = (i, backdateMs = 0) => {
      const last = i === stations.length - 1;
      const here = codes[stations[i]];
      const variation_status = delay > 0 ? 'LATE' : 'ON TIME';
      if (last) {
        send('0003', {
          train_id: trainId, toc_id: toc, event_type: 'ARRIVAL', loc_stanox: here,
          actual_timestamp: trustNow(), variation_status, timetable_variation: String(delay),
          next_report_stanox: '', next_report_run_time: '', train_terminated: 'true', platform: ' 1',
        });
        // Turn round and head back after a short layover.
        setTimeout(() => runTrain([...stations].reverse(), toc, prefix, kmh, 0, 0), rand(60e3, 180e3) / speed);
        return;
      }
      const nextCrs = stations[i + 1];
      const runMins = Math.max(2, Math.round((km(STATIONS[stations[i]], STATIONS[nextCrs]) / kmh) * 60));
      const simRunMs = (runMins * 60e3) / speed;
      send('0003', {
        train_id: trainId, toc_id: toc, event_type: 'DEPARTURE', loc_stanox: here,
        actual_timestamp: String(epochToTrustTime(Date.now() - backdateMs)),
        variation_status, timetable_variation: String(delay),
        next_report_stanox: codes[nextCrs], // Real TRUST gives whole minutes; demo time is scaled, so allow fractions.
        next_report_run_time: (runMins / speed).toFixed(2),
        train_terminated: 'false', platform: '',
      });
      // Arrive at the next station, dwell, depart again.
      setTimeout(() => {
        if (Math.random() < 0.2) delay = Math.max(0, delay + Math.round(rand(-2, 4)));
        if (i + 1 < stations.length - 1) {
          send('0003', {
            train_id: trainId, toc_id: toc, event_type: 'ARRIVAL', loc_stanox: codes[nextCrs],
            actual_timestamp: trustNow(), variation_status: delay > 0 ? 'LATE' : 'ON TIME',
            timetable_variation: String(delay), next_report_stanox: codes[nextCrs],
            next_report_run_time: '', train_terminated: 'false', platform: ' ' + (1 + Math.floor(Math.random() * 4)),
          });
          setTimeout(() => step(i + 1), rand(30e3, 90e3) / speed);
        } else {
          step(i + 1);
        }
      }, Math.max(0, simRunMs - backdateMs));
    };

    // Start part-way along a segment so the map is full straight away.
    if (startFraction > 0) {
      const nextCrs = stations[startIndex + 1];
      const runMins = Math.max(2, Math.round((km(STATIONS[stations[startIndex]], STATIONS[nextCrs]) / kmh) * 60));
      step(startIndex, startFraction * (runMins * 60e3) / speed);
    } else {
      step(startIndex);
    }
  }

  for (const [stations, toc, prefix, kmh, each] of ROUTES) {
    for (const dir of [stations, [...stations].reverse()]) {
      for (let k = 0; k < each; k++) {
        const startIndex = Math.floor(Math.random() * (dir.length - 1));
        runTrain(dir, toc, prefix, kmh, startIndex, Math.random() * 0.9);
      }
    }
  }
}

module.exports = { demoLocations, startDemo };
