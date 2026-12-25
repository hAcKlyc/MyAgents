export function WelcomeArt() {
  return (
    <div className="art" aria-hidden="true">
    <svg viewBox="0 0 560 208" className="picture" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="guide-sky" x2="0" y2="1"><stop stopColor="var(--sky)"/><stop offset=".8" stopColor="var(--haze)"/></linearGradient>
        <linearGradient id="guide-light" x2=".33" y2="1"><stop stopColor="#ffe6a1"/><stop offset="1" stopColor="#f6ad54"/></linearGradient>
        <linearGradient id="guide-paper" x2="0" y2="1"><stop stopColor="#fff9ed"/><stop offset="1" stopColor="#f1e0c3"/></linearGradient>
        <linearGradient id="guide-wood" x2="0" y2="1"><stop stopColor="var(--desk)"/><stop offset="1" stopColor="var(--paper-elevated)"/></linearGradient>
        <linearGradient id="guide-mist" x2="0" y2="1"><stop stopColor="var(--haze)" stopOpacity="0"/><stop offset="1" stopColor="var(--haze)"/></linearGradient>
        <filter id="guide-paperTooth" x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency=".53" stitchTiles="stitch" numOctaves="3" seed="6"/>
          <feColorMatrix type="saturate" values="0"/>
        </filter>
        <path id="guide-twinkle" d="M0 -10Q1 -1 8 0 Q1 1 0 10Q-1 1 -8 0Q-1 -1 0 -10" fill="currentColor"/>
        <path id="guide-pine" d="M0 0l-2 9 1.2-.3-2.3 5 1.5-.8L-4 19l2-.7-3.5 5.8 5 1.2V27h1v-1.7l4.5-1.4-3.3-6 2.2.5-2.4-5 1.3.3-2.2-5 1.1.1z" />
        <g id="guide-grove">
          <use href="#guide-pine" transform="translate(0,7) scale(.7)"/><use href="#guide-pine" x="5"/>
          <use href="#guide-pine" transform="translate(10,11) scale(.56)"/><use href="#guide-pine" transform="translate(15,5) scale(.86)"/>
          <use href="#guide-pine" transform="translate(23,9) scale(.75)"/><use href="#guide-pine" transform="translate(30,2) scale(1.2)"/>
        </g>
        <g id="guide-twig">
          <path d="M0 0Q27 -17 64 -18M15 -8Q24 -18 29 -31M21 -11Q39 -11 47 -4" fill="none" stroke="#796047" strokeWidth="1.7"/>
          <path d="M12 -7Q6 -22 17 -26Q20 -15 12 -7M22 -17Q15 -29 24 -36Q28 -25 22 -17M26 -23Q24 -36 40 -42Q41 -30 26 -23M40 -16Q43 -30 55 -31Q53 -20 40 -16M53 -18Q68 -28 77 -19Q66 -11 53 -18" fill="#808952"/>
          <path d="M28 -12Q35 -22 45 -21Q39 -11 28 -12M33 -11Q46 -14 55 -7Q43 -2 33 -11M41 -7Q53 -12 60 3Q47 2 41 -7M19 -9Q32 -11 39 3Q25 0 19 -9" fill="#526546"/>
        </g>
      </defs>
      <path fill="url(#guide-sky)" d="M0 0h560v169H0z"/>
      <circle cx="140" cy="82" r="66" fill="#ffc25d" opacity=".09"/>
      <circle cx="140" cy="82" r="52" fill="#ffc25d" opacity=".12"/>
      <circle cx="140" cy="82" r="39" fill="url(#guide-light)"/>
      <g fill="#fffdf5" opacity="var(--clouds)">
        <path d="M-16 72Q4 67 14 69Q35 59 46 65Q56 53 81 64Q96 62 107 70L157 74Q97 79 0 76Z"/>
        <path d="M303 65Q332 63 343 57Q355 55 364 57Q378 46 402 58Q432 60 440 64Q387 67 303 65"/>
        <path d="M416 88Q451 86 464 82Q484 69 494 76Q497 77 502 76Q531 57 565 76V88Z"/>
        <path d="M131 88q23 0 38 -5q12 -3 22 2q18 -1 32 5H130Z"/>
      </g>
      <path fill="var(--far)" d="M0 90L30 83Q46 83 67 99L98 103L122 98Q145 101 169 94Q191 84 202 84L224 75L280 92L312 83Q334 90 348 84Q375 74 393 82L418 94L447 95Q478 86 498 92Q530 86 560 70V157H0Z"/>
      <path fill="var(--middle)" d="M0 85Q24 79 75 104L104 117L170 126L197 118Q211 107 222 109L271 94L350 116Q384 110 406 97Q423 92 444 100L468 108L533 102L560 87V157H0Z"/>
      <path fill="url(#guide-mist)" d="M0 93H560V145H0Z"/>
      <path fill="var(--near)" d="M0 104Q58 126 104 124Q139 129 198 146L417 140Q441 112 475 114Q521 108 560 90V161H0Z"/>
      <g fill="var(--near)"><use href="#guide-grove" transform="translate(4 87) scale(1.22)"/><use href="#guide-grove" x="44" y="102"/><use href="#guide-grove" transform="translate(422 109) scale(.67)"/><use href="#guide-grove" x="460" y="93"/><use href="#guide-grove" transform="translate(513 62) scale(1.48)"/></g>
      <path d="M0 103H560V161H0Z" fill="url(#guide-mist)" opacity=".7"/>
      <use href="#guide-twig" transform="translate(-19 -6) rotate(48) scale(1.5)"/>
      <use href="#guide-twig" transform="translate(-9 23) rotate(90) scale(.92)"/>
      <use href="#guide-twig" transform="translate(570 55) scale(-1 1) rotate(-68) scale(1.2)"/>
      <g color="var(--spark)"><use href="#guide-twinkle" x="194" y="53"/><use href="#guide-twinkle" transform="translate(204 40) scale(.46)"/><use href="#guide-twinkle" transform="translate(329 85) scale(.68)"/><use href="#guide-twinkle" transform="translate(236 26) scale(.5)"/><use href="#guide-twinkle" transform="translate(467 54) scale(.64)"/></g>
      <path d="M322 72C347 65 373 25 391 40C406 56 370 66 372 47S407 29 425 32" stroke="var(--trail)" strokeWidth="1.45" strokeLinecap="round" fill="none" strokeDasharray="3.5 5"/>
      <g transform="translate(414 25) rotate(-12)" stroke="#ac733b" strokeLinejoin="round" strokeWidth="1.1">
        <path d="M0 0L44 -4L16 21L13 9Z" fill="#fff9e8"/><path d="M13 9L44 -4L18 12L16 21Z" fill="#e6b878"/><path d="M18 12L44 -4L30 21Z" fill="#fff7dc"/>
      </g>
      <path d="M0 152H560V208H0Z" fill="url(#guide-wood)"/>
      <path d="M0 152H560M0 165H100M120 172H164M425 170H554M298 182H367M5 176H66M40 158H107" stroke="#b4865a" strokeWidth="1" opacity=".22"/>
      <g fill="#815938" opacity=".21"><ellipse cx="292" cy="160" rx="138" ry="9"/><ellipse cx="123" cy="161" rx="68" ry="6"/><ellipse cx="482" cy="158" rx="43" ry="6"/></g>
      <g transform="translate(61 130)" stroke="#785437" strokeWidth="1.35" strokeLinejoin="round">
        <path d="M0 20Q-7 25 0 31H75V20Z" fill="#ac6541"/><path d="M10 21H74V29H10Q5 25 10 21Z" fill="url(#guide-paper)"/><path d="M19 24H66M40 27H48" opacity=".33"/>
        <path d="M61 25V37L57 34L53 37V25" fill="#c27246" strokeWidth=".85"/>
        <path d="M8 9H79Q86 14 79 20H8Z" fill="#8b9a75"/><path d="M10 11H70Q75 14 70 18H10Z" fill="#fff4d9"/>
        <g transform="rotate(-4 44 7)">
          <path d="M-2 -1H66V9H-2Q-7 3 -2 -1Z" fill="#e3a547"/><path d="M8 1H65V7H8Q4 4 8 1Z" fill="#fff6d6"/>
        </g>
      </g>
      <g transform="translate(151 128)" strokeLinejoin="round" stroke="#805d43" strokeWidth="1.5">
        <path d="M12 0C20 -7 4 -10 15 -18M22 -6C29 -12 15 -16 22 -23" stroke="#fff9e9" opacity=".87" strokeWidth="3" fill="none" strokeLinecap="round"/>
        <path d="M32 9C52 4 48 25 32 25L31 21C44 20 45 10 32 13Z" fill="#ffe8c2"/>
        <path d="M0 4Q2 33 7 34Q20 36 30 34Q33 31 34 4" fill="url(#guide-paper)"/>
        <ellipse cx="17" cy="4" rx="17" ry="4.3" fill="#fff7de"/><ellipse cx="17" cy="5" rx="14" ry="2.5" fill="#896045" stroke="none"/>
        <path d="M4 11L6 26" stroke="#fff" strokeWidth="2.5" opacity=".7"/><use href="#guide-twinkle" transform="translate(19,21) scale(.72)" color="#d98936" stroke="none"/>
      </g>
      <g transform="translate(473 133)">
        <path d="M0 3Q-8 -30 9 -54M0 -4Q-15 -27 -34 -28M-2 -16Q16 -30 32 -43M-3 -20L-25 -54M4 -3L33 -23" fill="none" stroke="#5d5f3d" strokeWidth="2.3"/>
        <path d="M3 -39Q0 -62 26 -60Q27 -39 3 -39M-8 -30Q-33 -32 -32 -62Q-9 -60 -8 -30M16 -28Q20 -50 46 -43Q40 -24 16 -28" fill="#899758" stroke="#6c7445"/>
        <path d="M-15 -18Q-18 -34 -46 -32Q-37 -12 -15 -18M11 -8Q30 -26 45 -20Q35 0 11 -8M-3 -21Q-11 -39 -1 -51Q11 -36 -3 -21" fill="#556d46"/>
        <path d="M2 -34L18 -53M-12 -36L-24 -52M16 -28L36 -39M-15 -18L-36 -28M14 -9L35 -17M-3 -27L0 -39" stroke="#d1c881" strokeWidth="1.4"/>
        <path d="M-22 -1L-16 24Q0 28 16 24L22 -1Z" fill="#c97d50" stroke="#8c5435" strokeWidth="1.6"/>
        <path d="M-19 0L-14 23L2 25L4 0Z" fill="#e49765"/><path d="M-24 -5Q-20 -8 24 -5V3Q0 6 -24 3Z" fill="#e9a369" stroke="#995f37" strokeWidth="1.5"/>
        <path d="M-14 7L-11 20" stroke="#ffd2a0" strokeWidth="2.5"/>
      </g>
      <rect width="560" height="198" filter="url(#guide-paperTooth)" opacity=".2" style={{mixBlendMode: 'multiply'}}/>
    </svg>
    <div className="pet waving"></div>
    <svg viewBox="0 0 560 208" className="picture" xmlns="http://www.w3.org/2000/svg">
      <g transform="translate(292 101)" strokeLinejoin="round">
        <ellipse cx="62" cy="63" rx="67" ry="5" fill="#6b432f" opacity=".2"/>
        <path d="M-7 58H108L109 64H-1Q-6 64 -7 58Z" fill="#969182" stroke="#625849" strokeWidth="1.8"/>
        <path d="M24 62L38 6Q39 1 44 1L121 1Q128 1 126 7L112 60Q111 63 108 63Z" fill="#b2b1a7" stroke="#524b40" strokeWidth="1.9"/>
        <path d="M28 60L42 6Q42 4 46 4H122L108 60Z" fill="#d6d2c4"/>
        <path d="M43 5L29 59L62 59L115 5Z" fill="#fffaf0" opacity=".31"/>
        <path d="M26 60L41 5H122" stroke="#fff9ed" fill="none" strokeWidth="1.8"/>
        <use href="#guide-twinkle" transform="translate(76 33) skewX(-14) scale(1.2)" color="#fffaf1"/>
      </g>
      <g transform="translate(209 163) rotate(4)">
        <path d="M0 0H42L65 16H14Z" fill="#fff8df" stroke="#bb986e"/>
        <path d="M13 4H36M17 7H40M21 10H32" stroke="#bdab91" strokeLinecap="round"/>
      </g>
      <g transform="translate(368 179) rotate(-7)">
        <rect width="58" height="5" fill="#e9a33d" stroke="#936733" rx="1"/>
        <path d="M0 0L-9 2L0 5Z" fill="#e4bf90" stroke="#895b35"/><path d="M-10 2L-6 1V3Z" fill="#544633"/>
        <rect x="49" width="4" height="5" fill="#b7b5ae"/><rect x="53" width="6" height="5" fill="#cc7652" rx="1"/>
      </g>
    </svg>
    </div>
  );
}
