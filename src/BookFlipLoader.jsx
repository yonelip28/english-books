// ספר פתוח שהדפים שלו מתדפדפים — מוצג בזמן שהספר נכתב.
// הדף המתהפך בנוי מפסים מקוננים, וכל פס מתכופף מעט ביחס לקודם, כך שהדף
// מתקמר כמו נייר אמיתי. כל התנועה היא CSS (transform ו-opacity), בלי טיימרים.
import React from "react";

const PAGE_W = 112;
const PAGE_H = 146;
const STRIPS = 8;
const STRIP_W = PAGE_W / STRIPS;
const TURN_SECONDS = 3.6;
const LEAVES = 3;

// דף מצויר: שורות טקסט (בדף הימני) או איור קטן ושורות (בדף השמאלי).
function pageImage(kind) {
  const lines = (from, count, short) =>
    Array.from({ length: count }, (_, i) => {
      const width = i === count - 1 ? short : 88 - ((i * 13) % 11);
      return `<rect x="12" y="${from + i * 9}" width="${width}" height="2.6" rx="1.3" fill="#8d8574" opacity=".55"/>`;
    }).join("");
  const body =
    kind === "picture"
      ? '<rect x="12" y="14" width="88" height="48" rx="3" fill="#e4eef2"/><circle cx="76" cy="29" r="7" fill="#e3ab55"/>' +
        '<path d="M12 62V50l20-16 18 17 14-11 36 22z" fill="#8aa58c"/><path d="M12 62l26-15 24 15z" fill="#5d7d6b"/>' +
        lines(74, 7, 46)
      : '<text x="11" y="35" font-family="Georgia,serif" font-size="27" font-weight="700" fill="#4a5a52">O</text>' +
        '<rect x="34" y="18" width="66" height="2.6" rx="1.3" fill="#8d8574" opacity=".55"/>' +
        '<rect x="34" y="27" width="60" height="2.6" rx="1.3" fill="#8d8574" opacity=".55"/>' +
        lines(42, 10, 52);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_W}" height="${PAGE_H}"><rect width="100%" height="100%" fill="#fdf9ee"/>${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const RIGHT_PAGE = pageImage("text");
const LEFT_PAGE = pageImage("picture");

// עומק הדף: ככל שמתרחקים מהכריכה הפס כהה מעט יותר, ברצף בין פס לפס.
// (בגב הדף הכיוון הפוך, כי הצד הזה מסובב ב-180 מעלות.)
const shade = (k, dir) =>
  `linear-gradient(${dir}deg, rgba(96,72,36,${(k * 0.05).toFixed(3)}), rgba(96,72,36,${((k + 1) * 0.05).toFixed(3)}))`;

function Strip({ k }) {
  return (
    <div className={k === 0 ? "ebf-strip ebf-turn" : "ebf-strip ebf-bend"}>
      <div
        className="ebf-face ebf-front"
        style={{ backgroundImage: RIGHT_PAGE, backgroundPosition: `-${k * STRIP_W}px 0` }}
      >
        <i style={{ background: shade(k, 90) }} />
      </div>
      <div
        className="ebf-face ebf-back"
        style={{ backgroundImage: LEFT_PAGE, backgroundPosition: `-${(STRIPS - 1 - k) * STRIP_W}px 0` }}
      >
        <i style={{ background: shade(k, 270) }} />
      </div>
      {k < STRIPS - 1 && <Strip k={k + 1} />}
    </div>
  );
}

const CSS = `
.ebf { position: relative; width: ${PAGE_W * 2 + 24}px; height: ${PAGE_H + 44}px; perspective: 760px; perspective-origin: 50% 10%; direction: ltr; }
.ebf-float { position: absolute; left: 12px; top: 26px; width: ${PAGE_W * 2}px; height: ${PAGE_H}px; transform-style: preserve-3d; animation: ebf-float 3.6s ease-in-out infinite; }
.ebf-book { position: absolute; inset: 0; transform-style: preserve-3d; transform: rotateX(27deg); }
.ebf-book > div:not(.ebf-leaf) { position: absolute; }
.ebf-cover { left: -8px; right: -8px; top: -5px; bottom: -8px; border-radius: 8px; transform: translateZ(-9px); box-shadow: inset 0 0 0 2px rgba(255,255,255,.22), inset 0 -4px 0 rgba(0,0,0,.22); }
.ebf-page { top: 0; width: ${PAGE_W}px; height: ${PAGE_H}px; background-color: #fdf9ee; }
.ebf-page::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.ebf-left { left: 0; border-radius: 4px 1px 1px 4px; box-shadow: -1px 1px 0 #eee5cf, -2px 2px 0 #d5c9ad, -3px 3px 0 #f1e9d6, -4px 4px 0 #cdbf9f; }
.ebf-left::after { background: linear-gradient(270deg, rgba(80,60,30,.34), rgba(80,60,30,.08) 14%, rgba(80,60,30,0) 40%); }
.ebf-right { left: ${PAGE_W}px; border-radius: 1px 4px 4px 1px; box-shadow: 1px 1px 0 #eee5cf, 2px 2px 0 #d5c9ad, 3px 3px 0 #f1e9d6, 4px 4px 0 #cdbf9f; }
.ebf-right::after { background: linear-gradient(90deg, rgba(80,60,30,.34), rgba(80,60,30,.08) 14%, rgba(80,60,30,0) 40%); }
.ebf-cast { top: 0; width: ${PAGE_W}px; height: ${PAGE_H}px; transform: translateZ(.6px); opacity: 0; animation: ebf-cast ${TURN_SECONDS / LEAVES}s ease-in-out infinite; }
.ebf-strip { position: absolute; top: 0; width: ${STRIP_W}px; height: ${PAGE_H}px; transform-origin: 0 50%; transform-style: preserve-3d; }
.ebf-turn { left: ${PAGE_W}px; transform: translateZ(1.4px); animation: ebf-turn ${TURN_SECONDS}s cubic-bezier(.45,.05,.35,1) infinite; }
.ebf-bend { left: ${STRIP_W}px; animation: ebf-bend ${TURN_SECONDS}s ease-in-out infinite; }
.ebf-face { position: absolute; top: 0; left: 0; width: ${STRIP_W + 0.7}px; height: 100%; background-color: #fdf9ee; background-size: ${PAGE_W}px ${PAGE_H}px; background-repeat: no-repeat; -webkit-backface-visibility: hidden; backface-visibility: hidden; }
.ebf-back { transform: rotateY(180deg); left: -0.7px; }
.ebf-leaf .ebf-strip, .ebf-leaf .ebf-face i { animation-delay: var(--ebf-d); }
.ebf-face i { position: absolute; inset: 0; opacity: 0; animation: ebf-shade ${TURN_SECONDS}s ease-in-out infinite; }
.ebf-spine { left: ${PAGE_W - 1}px; top: -2px; width: 2px; height: ${PAGE_H + 4}px; background: rgba(90,68,34,.35); transform: translateZ(.8px); }
.ebf-shadow { position: absolute; left: 6%; right: 6%; bottom: 0; height: 22px; border-radius: 50%; background: radial-gradient(closest-side, rgba(35,52,46,.26), rgba(35,52,46,0)); animation: ebf-shadow 3.6s ease-in-out infinite; }
.ebf-letter { position: absolute; top: 46px; font: 700 18px/1 Georgia, serif; font-style: normal; opacity: 0; pointer-events: none; animation: ebf-rise 3.6s ease-out infinite; }
@keyframes ebf-turn { 0% { transform: translateZ(1.4px) rotateY(0deg); } 56% { transform: translateZ(1.4px) rotateY(-180deg); } 100% { transform: translateZ(1.4px) rotateY(-180deg); } }
@keyframes ebf-bend { 0% { transform: rotateY(0deg); } 14% { transform: rotateY(-6.5deg); } 27% { transform: rotateY(-1.5deg); } 41% { transform: rotateY(5.5deg); } 56%, 100% { transform: rotateY(0deg); } }
@keyframes ebf-shade { 0% { opacity: 0; } 28% { opacity: 1; } 56%, 100% { opacity: 0; } }
@keyframes ebf-cast { 0%, 100% { opacity: .15; } 50% { opacity: .8; } }
@keyframes ebf-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-6px); } }
@keyframes ebf-shadow { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(.9); opacity: .7; } }
@keyframes ebf-rise { 0% { opacity: 0; transform: translate(0, 18px) scale(.5); } 22% { opacity: .85; } 100% { opacity: 0; transform: translate(var(--x), -46px) scale(1.1) rotate(var(--r)); } }
@media (max-width: 359px) { .ebf { zoom: .84; } }
@media (prefers-reduced-motion: reduce) {
  .ebf *, .ebf *::after { animation: none !important; }
  .ebf-turn, .ebf-letter, .ebf-cast { display: none; }
}
`;

const LETTERS = [
  { ch: "a", left: "22%", x: "-18px", r: "-24deg", delay: 0.3 },
  { ch: "B", left: "68%", x: "20px", r: "22deg", delay: 1.2 },
  { ch: "c", left: "46%", x: "-6px", r: "-10deg", delay: 2.1 },
  { ch: "d", left: "80%", x: "12px", r: "16deg", delay: 2.9 },
];

function BookFlipLoader({ color = "#23342E" }) {
  return (
    <div className="ebf" aria-hidden="true">
      <style>{CSS}</style>
      <div className="ebf-shadow" />
      <div className="ebf-float">
        <div className="ebf-book">
          <div className="ebf-cover" style={{ background: color }} />
          <div className="ebf-page ebf-left" style={{ backgroundImage: LEFT_PAGE }} />
          <div className="ebf-page ebf-right" style={{ backgroundImage: RIGHT_PAGE }} />
          <div
            className="ebf-cast"
            style={{ left: 0, background: "linear-gradient(270deg, rgba(70,50,20,.3), rgba(70,50,20,0) 80%)" }}
          />
          <div
            className="ebf-cast"
            style={{ left: PAGE_W, background: "linear-gradient(90deg, rgba(70,50,20,.3), rgba(70,50,20,0) 80%)" }}
          />
          <div className="ebf-spine" />
          {Array.from({ length: LEAVES }, (_, i) => (
            // כל דף מתחיל בשליש מחזור אחר, כך שתמיד יש דף באוויר.
            <div key={i} className="ebf-leaf" style={{ display: "contents", "--ebf-d": `${(i * TURN_SECONDS) / LEAVES}s` }}>
              <Strip k={0} />
            </div>
          ))}
        </div>
      </div>
      {LETTERS.map((l) => (
        <i
          key={l.ch}
          className="ebf-letter"
          style={{ left: l.left, color, "--x": l.x, "--r": l.r, animationDelay: `${l.delay}s` }}
        >
          {l.ch}
        </i>
      ))}
    </div>
  );
}

export default React.memo(BookFlipLoader);
