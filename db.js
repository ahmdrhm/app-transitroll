const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'app.db');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function getTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysISO(baseISO, delta) {
  const [y, m, d] = baseISO.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bus_routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      bus_number TEXT NOT NULL,
      driver_name TEXT NOT NULL,
      capacity INTEGER NOT NULL DEFAULT 42,
      status TEXT NOT NULL DEFAULT 'On time' CHECK (status IN ('On time', 'Delayed', 'Cancelled')),
      delay_minutes INTEGER NOT NULL DEFAULT 0,
      status_note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bus_stops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id INTEGER NOT NULL,
      stop_order INTEGER NOT NULL,
      stop_name TEXT NOT NULL,
      minutes_from_start INTEGER NOT NULL DEFAULT 0,
      landmark TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (route_id) REFERENCES bus_routes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS bus_timetables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_id INTEGER NOT NULL,
      day_type TEXT NOT NULL CHECK (day_type IN ('Weekday', 'Weekend')),
      service_label TEXT NOT NULL,
      departure_time TEXT NOT NULL,
      arrival_time TEXT NOT NULL,
      FOREIGN KEY (route_id) REFERENCES bus_routes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      student_id TEXT UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('student', 'admin')),
      department TEXT NOT NULL DEFAULT 'General Studies',
      route_id INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (route_id) REFERENCES bus_routes(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      session_type TEXT NOT NULL CHECK (session_type IN ('class', 'bus')),
      status TEXT NOT NULL CHECK (status IN ('Present', 'Late', 'Absent')),
      route_id INTEGER,
      note TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(student_id, date, session_type),
      FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (route_id) REFERENCES bus_routes(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_attendance_student_date ON attendance_records(student_id, date);
    CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_records(date);
    CREATE INDEX IF NOT EXISTS idx_stops_route ON bus_stops(route_id, stop_order);
    CREATE INDEX IF NOT EXISTS idx_timetable_route ON bus_timetables(route_id, day_type, departure_time);
  `);
}

function seedIfEmpty() {
  const existingUsers = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (existingUsers.cnt > 0) return;

  const now = new Date().toISOString();
  const today = getTodayISO();

  const insertRoute = db.prepare(`
    INSERT INTO bus_routes (code, name, origin, destination, bus_number, driver_name, capacity, status, delay_minutes, status_note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertStop = db.prepare(`
    INSERT INTO bus_stops (route_id, stop_order, stop_name, minutes_from_start, landmark)
    VALUES (?, ?, ?, ?, ?)
  `);

  const insertTime = db.prepare(`
    INSERT INTO bus_timetables (route_id, day_type, service_label, departure_time, arrival_time)
    VALUES (?, ?, ?, ?, ?)
  `);

  const routesSeed = [
    {
      code: 'R1',
      name: 'Northgate Express',
      origin: 'Northgate Station',
      destination: 'Main Campus Gate A',
      bus_number: 'BUS-104',
      driver_name: 'David Morales',
      capacity: 45,
      status: 'On time',
      delay_minutes: 0,
      status_note: 'Running smoothly with normal morning traffic.',
      stops: [
        ['Northgate Station', 0, 'Platform 3'],
        ['Maple Ridge Plaza', 8, 'East Entrance'],
        ['St. Jude Library', 17, 'Front Bay'],
        ['Lakeside Commons', 24, 'North Corner'],
        ['Main Campus Gate A', 32, 'Bus Loop'],
      ],
      timetables: [
        ['Weekday', 'Early Morning', '07:00', '07:32'],
        ['Weekday', 'Morning Peak', '07:45', '08:17'],
        ['Weekday', 'Midday Shuttle', '12:15', '12:47'],
        ['Weekday', 'Afternoon Return', '15:30', '16:02'],
        ['Weekday', 'Evening Return', '17:30', '18:02'],
        ['Weekend', 'Saturday Morning', '09:00', '09:32'],
        ['Weekend', 'Saturday Return', '14:30', '15:02'],
      ],
    },
    {
      code: 'R2',
      name: 'Riverside Connector',
      origin: 'Riverside Park',
      destination: 'Science Hall Loop',
      bus_number: 'BUS-208',
      driver_name: 'Priya Nair',
      capacity: 40,
      status: 'Delayed',
      delay_minutes: 12,
      status_note: 'Roadwork near Oak Bridge causing ~12 min slowdown.',
      stops: [
        ['Riverside Park', 0, 'South Pavilion'],
        ['Harbor Market', 10, 'Bus Shelter B'],
        ['Oak Bridge Crossing', 19, 'West Approach'],
        ['Central Tech Hub', 28, 'Clocktower Stop'],
        ['Science Hall Loop', 36, 'Rear Courtyard'],
      ],
      timetables: [
        ['Weekday', 'Morning Express', '07:10', '07:46'],
        ['Weekday', 'Morning Second', '08:00', '08:36'],
        ['Weekday', 'Lunch Service', '12:30', '13:06'],
        ['Weekday', 'Afternoon Return', '15:45', '16:21'],
        ['Weekday', 'Late Lab Return', '18:00', '18:36'],
        ['Weekend', 'Weekend Loop', '09:30', '10:06'],
        ['Weekend', 'Weekend Return', '15:00', '15:36'],
      ],
    },
    {
      code: 'R3',
      name: 'Eastside Campus Line',
      origin: 'Greenwood Terminal',
      destination: 'Main Campus Gate B',
      bus_number: 'BUS-312',
      driver_name: 'Marcus Chen',
      capacity: 48,
      status: 'On time',
      delay_minutes: 0,
      status_note: 'All stops operating as scheduled.',
      stops: [
        ['Greenwood Terminal', 0, 'Bay 1'],
        ['Cedar Avenue', 7, 'Pharmacy Corner'],
        ['Hilltop Residences', 15, 'Main Gate'],
        ['Civic Sports Complex', 23, 'Parking Lot C'],
        ['Main Campus Gate B', 30, 'Auditorium Stop'],
      ],
      timetables: [
        ['Weekday', 'Early Morning', '07:05', '07:35'],
        ['Weekday', 'Morning Peak', '07:50', '08:20'],
        ['Weekday', 'Midday Shuttle', '12:45', '13:15'],
        ['Weekday', 'Afternoon Return', '15:25', '15:55'],
        ['Weekday', 'Evening Return', '17:15', '17:45'],
        ['Weekend', 'Sunday/Sat Morning', '10:00', '10:30'],
      ],
    },
    {
      code: 'R4',
      name: 'Westview Direct',
      origin: 'Westview Mall',
      destination: 'Arts & Humanities Quad',
      bus_number: 'BUS-419',
      driver_name: 'Hannah Brooks',
      capacity: 38,
      status: 'Cancelled',
      delay_minutes: 0,
      status_note: 'Scheduled brake inspection today. Please board Route R1 or R2 as alternative.',
      stops: [
        ['Westview Mall', 0, 'Transit Bay 4'],
        ['Pinecrest Heights', 11, 'Community Center'],
        ['Sunset Boulevard', 20, 'West Overpass'],
        ['Arts & Humanities Quad', 30, 'Fountain Stop'],
      ],
      timetables: [
        ['Weekday', 'Morning Direct', '07:20', '07:50'],
        ['Weekday', 'Second Morning', '08:10', '08:40'],
        ['Weekday', 'Afternoon Return', '15:40', '16:10'],
        ['Weekday', 'Evening Return', '17:40', '18:10'],
        ['Weekend', 'Weekend Direct', '10:15', '10:45'],
      ],
    },
  ];

  const routeIds = {};
  for (const r of routesSeed) {
    const res = insertRoute.run(
      r.code, r.name, r.origin, r.destination, r.bus_number,
      r.driver_name, r.capacity, r.status, r.delay_minutes, r.status_note, now
    );
    const routeId = Number(res.lastInsertRowid);
    routeIds[r.code] = routeId;

    r.stops.forEach((s, idx) => {
      insertStop.run(routeId, idx + 1, s[0], s[1], s[2]);
    });
    for (const t of r.timetables) {
      insertTime.run(routeId, t[0], t[1], t[2], t[3]);
    }
  }

  const insertUser = db.prepare(`
    INSERT INTO users (name, email, student_id, password_hash, role, department, route_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertUser.run(
    'Elena Vance',
    'admin@school.edu',
    'ADM-001',
    hashPassword('Admin123!'),
    'admin',
    'Transit & Attendance Office',
    null,
    now
  );

  const studentsSeed = [
    ['Maya Lin', 'maya@student.edu', 'STU-2026-001', 'Student123!', 'Computer Science', routeIds.R1],
    ['Liam O\'Connor', 'liam@student.edu', 'STU-2026-002', 'Student123!', 'Mechanical Engineering', routeIds.R2],
    ['Sofia Reyes', 'sofia@student.edu', 'STU-2026-003', 'Student123!', 'Biology', routeIds.R3],
    ['Noah Patel', 'noah@student.edu', 'STU-2026-004', 'Student123!', 'Architecture', routeIds.R4],
    ['Amina Hassan', 'amina@student.edu', 'STU-2026-005', 'Student123!', 'Mathematics', routeIds.R1],
    ['Lucas Kim', 'lucas@student.edu', 'STU-2026-006', 'Student123!', 'Physics', routeIds.R2],
  ];

  const seededStudents = [];
  for (const s of studentsSeed) {
    const res = insertUser.run(s[0], s[1], s[2], hashPassword(s[3]), 'student', s[4], s[5], now);
    seededStudents.push({ id: Number(res.lastInsertRowid), name: s[0], route_id: s[5] });
  }

  const insertAttendance = db.prepare(`
    INSERT INTO attendance_records (student_id, date, session_type, status, route_id, note, recorded_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Seed last 10 days of realistic weekdays/history (skipping today for Maya so she can test live check-in too!)
  const classPatterns = [
    ['Present', 'Present', 'Present', 'Late', 'Present', 'Present', 'Present', 'Absent', 'Present', 'Present'],
    ['Present', 'Late', 'Present', 'Present', 'Late', 'Present', 'Present', 'Present', 'Present', 'Present'],
    ['Present', 'Present', 'Present', 'Present', 'Present', 'Present', 'Present', 'Present', 'Present', 'Late'],
    ['Present', 'Absent', 'Present', 'Present', 'Late', 'Absent', 'Present', 'Present', 'Present', 'Present'],
    ['Present', 'Present', 'Late', 'Present', 'Present', 'Present', 'Present', 'Present', 'Late', 'Present'],
    ['Present', 'Present', 'Present', 'Present', 'Absent', 'Present', 'Late', 'Present', 'Present', 'Present'],
  ];

  seededStudents.forEach((student, sIdx) => {
    for (let dayOffset = 10; dayOffset >= 1; dayOffset--) {
      const d = addDaysISO(today, -dayOffset);
      const classStatus = classPatterns[sIdx % classPatterns.length][10 - dayOffset];
      const busStatus = classStatus === 'Absent' ? 'Absent' : (dayOffset === 2 && sIdx === 1 ? 'Late' : 'Present');

      insertAttendance.run(
        student.id,
        d,
        'class',
        classStatus,
        student.route_id,
        classStatus === 'Late' ? 'Arrived 10 min after bell' : (classStatus === 'Absent' ? 'Excused absence' : ''),
        'Elena Vance',
        now,
        now
      );

      insertAttendance.run(
        student.id,
        d,
        'bus',
        busStatus,
        student.route_id,
        busStatus === 'Late' ? 'Delayed bus R2' : '',
        'System Gate',
        now,
        now
      );
    }

    // Today: pre-fill a few classmates so admin dashboard immediately shows live today stats,
    // leave Maya (index 0) unchecked so she can try one-click check-in right away!
    if (sIdx > 0 && sIdx < 5) {
      const status = sIdx === 1 ? 'Late' : (sIdx === 3 ? 'Absent' : 'Present');
      insertAttendance.run(
        student.id,
        today,
        'class',
        status,
        student.route_id,
        status === 'Late' ? 'Bus R2 delayed by roadwork' : (status === 'Absent' ? 'Bus R4 cancelled' : 'On-time arrival'),
        'Elena Vance',
        now,
        now
      );
    }
  });
}

initSchema();
seedIfEmpty();

module.exports = {
  db,
  hashPassword,
  verifyPassword,
  getTodayISO,
};
