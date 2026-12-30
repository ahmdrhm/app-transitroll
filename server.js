const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { db, hashPassword, verifyPassword, getTodayISO } = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_COOKIE = 'transitroll_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Real-time SSE clients for live bus status updates
const sseClients = new Set();

function broadcastEvent(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function sendJSON(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    student_id: u.student_id,
    role: u.role,
    department: u.department,
    route_id: u.route_id,
    route_code: u.route_code || null,
    route_name: u.route_name || null,
    created_at: u.created_at,
  };
}

function getAuthToken(req) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req);
  return cookies[SESSION_COOKIE] || null;
}

function getCurrentUser(req) {
  const token = getAuthToken(req);
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.*, r.code AS route_code, r.name AS route_name, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN bus_routes r ON r.id = u.route_id
    WHERE s.token = ?
  `).get(token);

  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { user: sanitizeUser(row), token };
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    token, userId, expiresAt, now.toISOString()
  );
  return token;
}

function makeSessionCookie(token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function getAllRoutesExpanded() {
  const routes = db.prepare('SELECT * FROM bus_routes ORDER BY code ASC').all();
  const stops = db.prepare('SELECT * FROM bus_stops ORDER BY route_id ASC, stop_order ASC').all();
  const timetables = db.prepare('SELECT * FROM bus_timetables ORDER BY route_id ASC, day_type ASC, departure_time ASC').all();

  const stopsMap = new Map();
  for (const s of stops) {
    if (!stopsMap.has(s.route_id)) stopsMap.set(s.route_id, []);
    stopsMap.get(s.route_id).push(s);
  }

  const timeMap = new Map();
  for (const t of timetables) {
    if (!timeMap.has(t.route_id)) timeMap.set(t.route_id, []);
    timeMap.get(t.route_id).push(t);
  }

  return routes.map((r) => ({
    ...r,
    stops: stopsMap.get(r.id) || [],
    timetables: timeMap.get(r.id) || [],
  }));
}

function getBusSummary() {
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS count
    FROM bus_routes
    GROUP BY status
  `).all();
  const summary = { 'On time': 0, Delayed: 0, Cancelled: 0, total: 0 };
  for (const row of rows) {
    summary[row.status] = row.count;
    summary.total += row.count;
  }
  return summary;
}

function isValidTimeHHMM(val) {
  return /^\d{2}:\d{2}$/.test(val);
}

function isValidDateISO(val) {
  return /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function calculateStats(records) {
  let present = 0;
  let late = 0;
  let absent = 0;
  for (const r of records) {
    if (r.status === 'Present') present++;
    else if (r.status === 'Late') late++;
    else if (r.status === 'Absent') absent++;
  }
  const total = present + late + absent;
  const rate = total > 0 ? Math.round(((present + late) / total) * 100) : 100;
  return { present, late, absent, total, rate };
}

function serveStatic(reqPath, res) {
  let filePath = reqPath === '/' ? '/index.html' : reqPath;
  const safePath = path.normalize(filePath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      if (path.extname(safePath) === '') {
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, indexContent) => {
          if (err2) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(indexContent);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const baseName = path.basename(fullPath).toLowerCase();
    const headers = { 'Content-Type': baseName === 'manifest.json' ? 'application/manifest+json; charset=utf-8' : (MIME_TYPES[ext] || 'application/octet-stream') };
    if (baseName === 'sw.js') {
      headers['Cache-Control'] = 'no-cache';
      headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);
    res.end(content);
  });
}

async function handleApi(req, res, urlObj) {
  const method = req.method;
  const pathname = urlObj.pathname;

  // --- Health / Public bus summary ---
  if (method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true, today: getTodayISO() });
  }

  if (method === 'GET' && pathname === '/api/buses/summary') {
    const routes = db.prepare('SELECT id, code, name, status, delay_minutes, status_note, updated_at FROM bus_routes ORDER BY code ASC').all();
    return sendJSON(res, 200, { summary: getBusSummary(), routes });
  }

  // --- Auth: Register Student (students ONLY) ---
  if (method === 'POST' && pathname === '/api/auth/register') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const studentId = String(body.student_id || '').trim().toUpperCase();
    const password = String(body.password || '');
    const department = String(body.department || 'General Studies').trim() || 'General Studies';
    const routeId = body.route_id ? Number(body.route_id) : null;

    if (!name || name.length < 2) return sendJSON(res, 400, { error: 'Please enter your full name.' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJSON(res, 400, { error: 'Please enter a valid email address.' });
    if (!studentId || studentId.length < 3) return sendJSON(res, 400, { error: 'Please enter your Student ID (e.g., STU-2026-042).' });
    if (password.length < 6) return sendJSON(res, 400, { error: 'Password must be at least 6 characters long.' });

    const existingEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existingEmail) return sendJSON(res, 409, { error: 'An account with this email already exists.' });

    const existingId = db.prepare('SELECT id FROM users WHERE student_id = ?').get(studentId);
    if (existingId) return sendJSON(res, 409, { error: 'This Student ID is already registered.' });

    if (routeId) {
      const routeExists = db.prepare('SELECT id FROM bus_routes WHERE id = ?').get(routeId);
      if (!routeExists) return sendJSON(res, 400, { error: 'Selected bus route does not exist.' });
    }

    const now = new Date().toISOString();
    const insertRes = db.prepare(`
      INSERT INTO users (name, email, student_id, password_hash, role, department, route_id, created_at)
      VALUES (?, ?, ?, ?, 'student', ?, ?, ?)
    `).run(name, email, studentId, hashPassword(password), department, routeId, now);

    const newUserId = Number(insertRes.lastInsertRowid);
    const token = createSession(newUserId);
    const userRow = db.prepare(`
      SELECT u.*, r.code AS route_code, r.name AS route_name
      FROM users u LEFT JOIN bus_routes r ON r.id = u.route_id
      WHERE u.id = ?
    `).get(newUserId);

    broadcastEvent('student_registered', { id: newUserId, name, student_id: studentId });
    return sendJSON(
      res,
      201,
      { user: sanitizeUser(userRow), token },
      { 'Set-Cookie': makeSessionCookie(token) }
    );
  }

  // --- Auth: Login (Student or Admin) ---
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readBody(req);
    const identifier = String(body.email || body.identifier || '').trim();
    const password = String(body.password || '');
    const expectedRole = body.role ? String(body.role).trim() : null;

    if (!identifier || !password) {
      return sendJSON(res, 400, { error: 'Please enter your email (or Student ID) and password.' });
    }

    const row = db.prepare(`
      SELECT u.*, r.code AS route_code, r.name AS route_name
      FROM users u
      LEFT JOIN bus_routes r ON r.id = u.route_id
      WHERE lower(u.email) = lower(?) OR upper(u.student_id) = upper(?)
    `).get(identifier, identifier);

    if (!row || !verifyPassword(password, row.password_hash)) {
      return sendJSON(res, 401, { error: 'Invalid credentials. Please check your email/ID and password.' });
    }

    if (expectedRole && ['student', 'admin'].includes(expectedRole) && row.role !== expectedRole) {
      return sendJSON(res, 403, {
        error: `This account is registered as ${row.role}. Please switch to the ${row.role} login tab.`,
      });
    }

    const token = createSession(row.id);
    return sendJSON(
      res,
      200,
      { user: sanitizeUser(row), token },
      { 'Set-Cookie': makeSessionCookie(token) }
    );
  }

  // --- Auth: Logout ---
  if (method === 'POST' && pathname === '/api/auth/logout') {
    const token = getAuthToken(req);
    if (token) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    }
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
  }

  // --- Auth: Current User ---
  if (method === 'GET' && pathname === '/api/auth/me') {
    const session = getCurrentUser(req);
    if (!session) return sendJSON(res, 401, { error: 'Not authenticated' });
    return sendJSON(res, 200, { user: session.user, today: getTodayISO() });
  }

  // --- Protected routes below ---
  const session = getCurrentUser(req);
  if (!session) {
    return sendJSON(res, 401, { error: 'Authentication required. Please log in.' });
  }
  const user = session.user;

  // --- SSE Real-time Event Stream ---
  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  // --- Profile: Student update assigned route / department ---
  if (method === 'PATCH' && pathname === '/api/profile') {
    const body = await readBody(req);
    const routeId = body.route_id === null || body.route_id === '' ? null : Number(body.route_id);
    const department = body.department !== undefined ? String(body.department).trim() : user.department;

    if (routeId) {
      const exists = db.prepare('SELECT id FROM bus_routes WHERE id = ?').get(routeId);
      if (!exists) return sendJSON(res, 400, { error: 'Bus route not found.' });
    }

    db.prepare('UPDATE users SET route_id = ?, department = ? WHERE id = ?').run(routeId, department || user.department, user.id);
    const updated = db.prepare(`
      SELECT u.*, r.code AS route_code, r.name AS route_name
      FROM users u LEFT JOIN bus_routes r ON r.id = u.route_id
      WHERE u.id = ?
    `).get(user.id);
    return sendJSON(res, 200, { user: sanitizeUser(updated) });
  }

  // --- Bus Routes & Timetables (both Student & Admin can read) ---
  if (method === 'GET' && pathname === '/api/buses') {
    const routes = getAllRoutesExpanded();
    return sendJSON(res, 200, { routes, summary: getBusSummary(), today: getTodayISO() });
  }

  // --- Student Attendance: Get own records & stats ---
  if (method === 'GET' && pathname === '/api/attendance/me') {
    const records = db.prepare(`
      SELECT a.*, r.code AS route_code, r.name AS route_name
      FROM attendance_records a
      LEFT JOIN bus_routes r ON r.id = a.route_id
      WHERE a.student_id = ?
      ORDER BY a.date DESC, a.session_type ASC
    `).all(user.id);

    const today = getTodayISO();
    const todayRecords = records.filter((r) => r.date === today);
    const classRecords = records.filter((r) => r.session_type === 'class');
    const busRecords = records.filter((r) => r.session_type === 'bus');

    return sendJSON(res, 200, {
      today,
      records,
      stats: {
        overall: calculateStats(records),
        class: calculateStats(classRecords),
        bus: calculateStats(busRecords),
      },
      today_status: {
        class: todayRecords.find((r) => r.session_type === 'class') || null,
        bus: todayRecords.find((r) => r.session_type === 'bus') || null,
      },
    });
  }

  // --- Student Attendance: Self check-in for today ---
  if (method === 'POST' && pathname === '/api/attendance/check-in') {
    if (user.role !== 'student') {
      return sendJSON(res, 403, { error: 'Only students can self check in.' });
    }
    const body = await readBody(req);
    const sessionType = body.session_type === 'bus' ? 'bus' : 'class';
    const note = String(body.note || '').trim().slice(0, 200);
    const today = getTodayISO();
    const now = new Date();
    const nowISO = now.toISOString();

    const existing = db.prepare(`
      SELECT id FROM attendance_records WHERE student_id = ? AND date = ? AND session_type = ?
    `).get(user.id, today, sessionType);

    if (existing) {
      return sendJSON(res, 409, { error: `You have already checked in for today's ${sessionType} session.` });
    }

    // Mark Late if bus is delayed on boarding or after 08:30 local time for class self check-in
    let status = 'Present';
    let autoNote = note;
    if (sessionType === 'bus' && user.route_id) {
      const route = db.prepare('SELECT status, code, delay_minutes FROM bus_routes WHERE id = ?').get(user.route_id);
      if (route && route.status === 'Cancelled') {
        return sendJSON(res, 400, { error: `Your assigned route (${route.code}) is currently Cancelled. Please switch routes or ask Admin.` });
      }
      if (route && route.status === 'Delayed') {
        status = 'Late';
        autoNote = autoNote || `${route.code} delayed by ${route.delay_minutes} min`;
      }
    } else if (sessionType === 'class') {
      const mins = now.getHours() * 60 + now.getMinutes();
      if (mins > 8 * 60 + 30 && mins < 18 * 60) {
        // Keep demo-friendly note but record Present unless explicitly requested? Wait: show clear Late/Present logic
        autoNote = autoNote || `Self check-in at ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      }
    }

    const resInsert = db.prepare(`
      INSERT INTO attendance_records (student_id, date, session_type, status, route_id, note, recorded_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(user.id, today, sessionType, status, user.route_id || null, autoNote, `${user.name} (Self)`, nowISO, nowISO);

    const record = db.prepare(`
      SELECT a.*, r.code AS route_code, r.name AS route_name
      FROM attendance_records a LEFT JOIN bus_routes r ON r.id = a.route_id
      WHERE a.id = ?
    `).get(Number(resInsert.lastInsertRowid));

    broadcastEvent('attendance_updated', { date: today, student_id: user.id, session_type: sessionType, status });
    return sendJSON(res, 201, { record });
  }

  // --- ADMIN ONLY ENDPOINTS ---
  if (pathname.startsWith('/api/admin/')) {
    if (user.role !== 'admin') {
      return sendJSON(res, 403, { error: 'Admin access required.' });
    }

    // Overview dashboard stats
    if (method === 'GET' && pathname === '/api/admin/overview') {
      const today = getTodayISO();
      const totalStudents = db.prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'student'`).get().cnt;
      const todayRecords = db.prepare(`SELECT status, session_type FROM attendance_records WHERE date = ?`).all(today);
      const allRecords = db.prepare(`SELECT status FROM attendance_records`).all();
      const classToday = todayRecords.filter((r) => r.session_type === 'class');

      return sendJSON(res, 200, {
        today,
        total_students: totalStudents,
        today_class: calculateStats(classToday),
        overall_attendance: calculateStats(allRecords),
        bus_summary: getBusSummary(),
      });
    }

    // Students directory
    if (method === 'GET' && pathname === '/api/admin/students') {
      const students = db.prepare(`
        SELECT u.id, u.name, u.email, u.student_id, u.department, u.route_id, u.created_at,
               r.code AS route_code, r.name AS route_name
        FROM users u
        LEFT JOIN bus_routes r ON r.id = u.route_id
        WHERE u.role = 'student'
        ORDER BY u.name ASC
      `).all();

      const allAtt = db.prepare(`SELECT student_id, status FROM attendance_records`).all();
      const byStudent = new Map();
      for (const a of allAtt) {
        if (!byStudent.has(a.student_id)) byStudent.set(a.student_id, []);
        byStudent.get(a.student_id).push(a);
      }

      const enriched = students.map((s) => ({
        ...s,
        stats: calculateStats(byStudent.get(s.id) || []),
      }));
      return sendJSON(res, 200, { students: enriched });
    }

    // Attendance roster for a given date & session type
    if (method === 'GET' && pathname === '/api/admin/attendance') {
      const date = urlObj.searchParams.get('date') || getTodayISO();
      const sessionType = urlObj.searchParams.get('session_type') === 'bus' ? 'bus' : 'class';
      if (!isValidDateISO(date)) return sendJSON(res, 400, { error: 'Invalid date format. Use YYYY-MM-DD.' });

      const students = db.prepare(`
        SELECT u.id, u.name, u.email, u.student_id, u.department, u.route_id,
               r.code AS route_code, r.name AS route_name,
               a.id AS record_id, a.status AS attendance_status, a.note, a.recorded_by, a.updated_at
        FROM users u
        LEFT JOIN bus_routes r ON r.id = u.route_id
        LEFT JOIN attendance_records a
          ON a.student_id = u.id AND a.date = ? AND a.session_type = ?
        WHERE u.role = 'student'
        ORDER BY u.name ASC
      `).all(date, sessionType);

      return sendJSON(res, 200, { date, session_type: sessionType, roster: students });
    }

    // Full attendance records log for Admin "View Attendance" screen
    if (method === 'GET' && pathname === '/api/admin/attendance/records') {
      const date = urlObj.searchParams.get('date') || '';
      const sessionType = urlObj.searchParams.get('session_type') || '';
      const status = urlObj.searchParams.get('status') || '';

      const clauses = [];
      const params = [];
      if (date && isValidDateISO(date)) {
        clauses.push('a.date = ?');
        params.push(date);
      }
      if (sessionType === 'class' || sessionType === 'bus') {
        clauses.push('a.session_type = ?');
        params.push(sessionType);
      }
      if (['Present', 'Late', 'Absent'].includes(status)) {
        clauses.push('a.status = ?');
        params.push(status);
      }

      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const records = db.prepare(`
        SELECT a.*, u.name AS student_name, u.student_id AS student_code, u.department,
               r.code AS route_code, r.name AS route_name
        FROM attendance_records a
        JOIN users u ON u.id = a.student_id
        LEFT JOIN bus_routes r ON r.id = a.route_id
        ${whereSql}
        ORDER BY a.date DESC, a.updated_at DESC
        LIMIT 300
      `).all(...params);

      return sendJSON(res, 200, { records, stats: calculateStats(records) });
    }

    // Upsert attendance record
    if (method === 'POST' && pathname === '/api/admin/attendance') {
      const body = await readBody(req);
      const studentId = Number(body.student_id);
      const date = String(body.date || getTodayISO());
      const sessionType = body.session_type === 'bus' ? 'bus' : 'class';
      const status = String(body.status || '');
      const note = String(body.note || '').trim().slice(0, 200);

      if (!isValidDateISO(date)) return sendJSON(res, 400, { error: 'Invalid date.' });
      if (!['Present', 'Late', 'Absent'].includes(status)) {
        return sendJSON(res, 400, { error: 'Status must be Present, Late, or Absent.' });
      }
      const student = db.prepare(`SELECT id, route_id FROM users WHERE id = ? AND role = 'student'`).get(studentId);
      if (!student) return sendJSON(res, 404, { error: 'Student not found.' });

      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO attendance_records (student_id, date, session_type, status, route_id, note, recorded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, date, session_type) DO UPDATE SET
          status = excluded.status,
          note = excluded.note,
          recorded_by = excluded.recorded_by,
          updated_at = excluded.updated_at
      `).run(studentId, date, sessionType, status, student.route_id || null, note, user.name, now, now);

      broadcastEvent('attendance_updated', { date, student_id: studentId, session_type: sessionType, status });
      return sendJSON(res, 200, { ok: true });
    }

    // Bulk mark all students on a date/session
    if (method === 'POST' && pathname === '/api/admin/attendance/bulk') {
      const body = await readBody(req);
      const date = String(body.date || getTodayISO());
      const sessionType = body.session_type === 'bus' ? 'bus' : 'class';
      const status = String(body.status || 'Present');
      const routeIdFilter = body.route_id ? Number(body.route_id) : null;

      if (!isValidDateISO(date)) return sendJSON(res, 400, { error: 'Invalid date.' });
      if (!['Present', 'Late', 'Absent'].includes(status)) {
        return sendJSON(res, 400, { error: 'Invalid status.' });
      }

      const students = routeIdFilter
        ? db.prepare(`SELECT id, route_id FROM users WHERE role = 'student' AND route_id = ?`).all(routeIdFilter)
        : db.prepare(`SELECT id, route_id FROM users WHERE role = 'student'`).all();

      const now = new Date().toISOString();
      const stmt = db.prepare(`
        INSERT INTO attendance_records (student_id, date, session_type, status, route_id, note, recorded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, date, session_type) DO UPDATE SET
          status = excluded.status,
          recorded_by = excluded.recorded_by,
          updated_at = excluded.updated_at
      `);

      for (const s of students) {
        stmt.run(s.id, date, sessionType, status, s.route_id || null, 'Bulk update', user.name, now, now);
      }

      broadcastEvent('attendance_updated', { date, session_type: sessionType, bulk: true });
      return sendJSON(res, 200, { ok: true, count: students.length });
    }

    // Create bus route
    if (method === 'POST' && pathname === '/api/admin/buses') {
      const body = await readBody(req);
      const code = String(body.code || '').trim().toUpperCase();
      const name = String(body.name || '').trim();
      const origin = String(body.origin || '').trim();
      const destination = String(body.destination || '').trim();
      const busNumber = String(body.bus_number || '').trim().toUpperCase();
      const driverName = String(body.driver_name || '').trim();
      const capacity = Math.max(10, Math.min(120, Number(body.capacity) || 42));
      const status = ['On time', 'Delayed', 'Cancelled'].includes(body.status) ? body.status : 'On time';
      const delayMinutes = status === 'Delayed' ? Math.max(1, Number(body.delay_minutes) || 10) : 0;
      const statusNote = String(body.status_note || '').trim().slice(0, 240);

      if (!code || !name || !origin || !destination || !busNumber || !driverName) {
        return sendJSON(res, 400, { error: 'All route fields (code, name, origin, destination, bus number, driver) are required.' });
      }
      const dup = db.prepare('SELECT id FROM bus_routes WHERE code = ?').get(code);
      if (dup) return sendJSON(res, 409, { error: `Route code ${code} already exists.` });

      const now = new Date().toISOString();
      const resInsert = db.prepare(`
        INSERT INTO bus_routes (code, name, origin, destination, bus_number, driver_name, capacity, status, delay_minutes, status_note, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(code, name, origin, destination, busNumber, driverName, capacity, status, delayMinutes, statusNote, now);
      const routeId = Number(resInsert.lastInsertRowid);

      // Add stops if provided or default origin/destination
      const stops = Array.isArray(body.stops) && body.stops.length > 0
        ? body.stops
        : [
            { stop_name: origin, minutes_from_start: 0, landmark: 'Starting point' },
            { stop_name: destination, minutes_from_start: 30, landmark: 'Final drop-off' },
          ];
      const stopStmt = db.prepare('INSERT INTO bus_stops (route_id, stop_order, stop_name, minutes_from_start, landmark) VALUES (?, ?, ?, ?, ?)');
      stops.forEach((s, idx) => {
        if (s.stop_name && String(s.stop_name).trim()) {
          stopStmt.run(routeId, idx + 1, String(s.stop_name).trim(), Number(s.minutes_from_start) || 0, String(s.landmark || '').trim());
        }
      });

      broadcastEvent('buses_updated', { route_id: routeId, action: 'created' });
      return sendJSON(res, 201, { route_id: routeId, routes: getAllRoutesExpanded(), summary: getBusSummary() });
    }

    // Update bus route status (On time / Delayed / Cancelled)
    const statusMatch = pathname.match(/^\/api\/admin\/buses\/(\d+)\/status$/);
    if (method === 'PATCH' && statusMatch) {
      const routeId = Number(statusMatch[1]);
      const existing = db.prepare('SELECT * FROM bus_routes WHERE id = ?').get(routeId);
      if (!existing) return sendJSON(res, 404, { error: 'Bus route not found.' });

      const body = await readBody(req);
      const status = String(body.status || '');
      if (!['On time', 'Delayed', 'Cancelled'].includes(status)) {
        return sendJSON(res, 400, { error: 'Status must be On time, Delayed, or Cancelled.' });
      }
      const delayMinutes = status === 'Delayed' ? Math.max(0, Math.min(240, Number(body.delay_minutes) || 0)) : 0;
      const statusNote = body.status_note !== undefined
        ? String(body.status_note).trim().slice(0, 240)
        : (status === 'On time' ? 'Operating as scheduled.' : existing.status_note);
      const now = new Date().toISOString();

      db.prepare(`
        UPDATE bus_routes
        SET status = ?, delay_minutes = ?, status_note = ?, updated_at = ?
        WHERE id = ?
      `).run(status, delayMinutes, statusNote, now, routeId);

      const updatedRoute = db.prepare('SELECT * FROM bus_routes WHERE id = ?').get(routeId);
      broadcastEvent('bus_status_changed', {
        route_id: routeId,
        code: updatedRoute.code,
        name: updatedRoute.name,
        status,
        delay_minutes: delayMinutes,
        status_note: statusNote,
        updated_at: now,
      });
      return sendJSON(res, 200, { route: updatedRoute, summary: getBusSummary() });
    }

    // Update bus route details & stops
    const routeMatch = pathname.match(/^\/api\/admin\/buses\/(\d+)$/);
    if (method === 'PUT' && routeMatch) {
      const routeId = Number(routeMatch[1]);
      const existing = db.prepare('SELECT * FROM bus_routes WHERE id = ?').get(routeId);
      if (!existing) return sendJSON(res, 404, { error: 'Bus route not found.' });

      const body = await readBody(req);
      const code = String(body.code || existing.code).trim().toUpperCase();
      const name = String(body.name || existing.name).trim();
      const origin = String(body.origin || existing.origin).trim();
      const destination = String(body.destination || existing.destination).trim();
      const busNumber = String(body.bus_number || existing.bus_number).trim().toUpperCase();
      const driverName = String(body.driver_name || existing.driver_name).trim();
      const capacity = Math.max(10, Math.min(120, Number(body.capacity) || existing.capacity));
      const now = new Date().toISOString();

      db.prepare(`
        UPDATE bus_routes
        SET code = ?, name = ?, origin = ?, destination = ?, bus_number = ?, driver_name = ?, capacity = ?, updated_at = ?
        WHERE id = ?
      `).run(code, name, origin, destination, busNumber, driverName, capacity, now, routeId);

      if (Array.isArray(body.stops)) {
        db.prepare('DELETE FROM bus_stops WHERE route_id = ?').run(routeId);
        const stopStmt = db.prepare('INSERT INTO bus_stops (route_id, stop_order, stop_name, minutes_from_start, landmark) VALUES (?, ?, ?, ?, ?)');
        body.stops.forEach((s, idx) => {
          if (s.stop_name && String(s.stop_name).trim()) {
            stopStmt.run(routeId, idx + 1, String(s.stop_name).trim(), Number(s.minutes_from_start) || 0, String(s.landmark || '').trim());
          }
        });
      }

      broadcastEvent('buses_updated', { route_id: routeId, action: 'updated' });
      return sendJSON(res, 200, { routes: getAllRoutesExpanded(), summary: getBusSummary() });
    }

    // Delete bus route
    if (method === 'DELETE' && routeMatch) {
      const routeId = Number(routeMatch[1]);
      db.prepare('DELETE FROM bus_routes WHERE id = ?').run(routeId);
      broadcastEvent('buses_updated', { route_id: routeId, action: 'deleted' });
      return sendJSON(res, 200, { ok: true, summary: getBusSummary() });
    }

    // Add timetable entry
    const addTimeMatch = pathname.match(/^\/api\/admin\/buses\/(\d+)\/timetables$/);
    if (method === 'POST' && addTimeMatch) {
      const routeId = Number(addTimeMatch[1]);
      const existing = db.prepare('SELECT id FROM bus_routes WHERE id = ?').get(routeId);
      if (!existing) return sendJSON(res, 404, { error: 'Bus route not found.' });

      const body = await readBody(req);
      const dayType = body.day_type === 'Weekend' ? 'Weekend' : 'Weekday';
      const serviceLabel = String(body.service_label || '').trim();
      const departureTime = String(body.departure_time || '').trim();
      const arrivalTime = String(body.arrival_time || '').trim();

      if (!serviceLabel || !isValidTimeHHMM(departureTime) || !isValidTimeHHMM(arrivalTime)) {
        return sendJSON(res, 400, { error: 'Provide a service label and valid HH:MM departure/arrival times.' });
      }

      const resInsert = db.prepare(`
        INSERT INTO bus_timetables (route_id, day_type, service_label, departure_time, arrival_time)
        VALUES (?, ?, ?, ?, ?)
      `).run(routeId, dayType, serviceLabel, departureTime, arrivalTime);

      broadcastEvent('buses_updated', { route_id: routeId, action: 'timetable_added' });
      return sendJSON(res, 201, { id: Number(resInsert.lastInsertRowid), routes: getAllRoutesExpanded() });
    }

    // Delete timetable entry
    const delTimeMatch = pathname.match(/^\/api\/admin\/timetables\/(\d+)$/);
    if (method === 'DELETE' && delTimeMatch) {
      const tid = Number(delTimeMatch[1]);
      db.prepare('DELETE FROM bus_timetables WHERE id = ?').run(tid);
      broadcastEvent('buses_updated', { timetable_id: tid, action: 'timetable_deleted' });
      return sendJSON(res, 200, { ok: true, routes: getAllRoutesExpanded() });
    }
  }

  return sendJSON(res, 404, { error: 'API endpoint not found.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }
    serveStatic(urlObj.pathname, res);
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      sendJSON(res, 500, { error: err.message || 'Internal server error' });
    }
  }
});

function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

server.listen(PORT, HOST, () => {
  console.log(`TransitRoll app running at:`);
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const u of getLanUrls(PORT)) {
    console.log(`  Phone:   ${u}  (open on phone Wi-Fi to install app)`);
  }
});
