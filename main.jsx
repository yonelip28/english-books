// Entry point. Order matters: globals first, then the app (which renders itself
// after appStorage has loaded — see the bottom of app.jsx).
import "./globals.js";
import "./app.jsx";
// Visual polish layer (depth, sheen, glass, micro-borders). Visual only — delete this line to switch it off.
import "./polish.css";
