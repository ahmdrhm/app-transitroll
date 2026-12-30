# TransitRoll — Student Attendance & Campus Bus App

An installable **Progressive Web App (PWA)** and standalone desktop/mobile app built with **zero external dependencies** (Node.js 24 `node:http`, `node:sqlite`, `node:crypto`).

## Core App Screens

1. **Login & Registration Page**
   - Students can self-register (`name`, `student_id`, `department`, `email`, `password`, assigned bus route).
   - Both **Students** and **Admins** can log in with role-based access control.
   - Includes one-click demo fill buttons and an **Install App** button.

2. **Record Attendance**
   - **Students**: Dedicated tap-friendly screen to record **Class Attendance** and **Bus Boarding** for today, with optional notes and live bus status check (`Delayed` records as `Late`, `Cancelled` warns/blocks boarding).
   - **Admins**: Mark daily student attendance (`Present` / `Late` / `Absent`) by date, session type, and bus route, add notes, use **Mark All Present**, and **Export CSV**.

3. **View Attendance**
   - **Students**: Overall %, class vs. bus boarding rates, stacked breakdown bar chart, recent 10-day strip, and filterable history table.
   - **Admins**: Filterable attendance analytics breakdown and complete multi-student attendance history log (filter by date, session type, status, or search) with CSV export.

4. **Bus Routes, Timetables & Live Status**
   - Browse routes, expandable stop timelines, Weekday/Weekend timetables, and real-time status badges: **On time**, **Delayed**, or **Cancelled** (live broadcast via Server-Sent Events).

## Launch as an App

### Windows Desktop App (One Click)
Double-click **`Launch-TransitRoll.bat`** in this folder. It starts the server in the background and opens TransitRoll in its own dedicated app window (no browser address bar or tabs).

### Install on Android / iPhone / Desktop Browser
Run:
```powershell
cd C:\Users\ACER\.gemini\antigravity\scratch\student-attendance-bus
node server.js
```
The terminal prints both:
- **Local:** `http://localhost:3000`
- **Phone (Wi-Fi):** `http://<your-ip>:3000`

Open it on your device and click **Install App** (or Safari → **Share → Add to Home Screen** on iPhone/iPad).

## Demo Accounts

| Role | Email / ID | Password |
| :--- | :--- | :--- |
| **Admin** | `admin@school.edu` | `Admin123!` |
| **Student** | `maya@student.edu` (`STU-2026-001`) | `Student123!` |

Data persists automatically in `data/app.db`.
