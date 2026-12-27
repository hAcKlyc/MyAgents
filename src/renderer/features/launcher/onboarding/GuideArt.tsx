import logo from '@/assets/runtime-icons/myagents.png';
import claude from '@/assets/runtime-icons/claude-code.png';
import codex from '@/assets/runtime-icons/codex.png';
import deepseek from '@/assets/onboarding/deepseek.png';
import kimi from '@/assets/onboarding/moonshot.png';
import gemini from '@/assets/onboarding/gemini.png';

export { WelcomeArt } from './WelcomeArt';

// Compact version of the website's provider diagram. All marks belong to
// the same radio label, even on narrow windows where they form one row.
const nodes = [
  ['claude', claude, 31, 62, 65, 47],
  ['gemini', gemini, 128, 21, 163, 45],
  ['deepseek', deepseek, 225, 62, 210, 97],
  ['codex', codex, 188, 126, 129, 131],
  ['kimi', kimi, 68, 126, 43, 85],
] as const;

export function ProviderOrbit() {
  return (
    <span className="choice-art" aria-hidden="true">
      <svg className="traces" viewBox="0 0 256 160" fill="none" stroke="currentColor" strokeWidth=".9">
        <ellipse cx="128" cy="79" rx="102" ry="58" opacity=".44" />
        <ellipse
          cx="128"
          cy="79"
          rx="111"
          ry="65"
          opacity=".63"
          strokeWidth="1.3"
          strokeDasharray=".15 5"
          strokeLinecap="round"
        />
        {nodes.map(([name, , x, y, cx, cy], i) => {
          const d = `M ${x} ${y} Q ${cx} ${cy} 128 79`;
          return (
            <g key={name}>
              <path d={d} opacity=".57" />
              <path
                className="spark"
                d={d}
                pathLength="100"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeDasharray=".3 99.7"
                strokeDashoffset={-30 - i * 5}
                style={{ animationDelay: `-${0.7 * i}s` }}
              />
            </g>
          );
        })}
        <g transform="translate(128 79) rotate(-27)">
          <ellipse rx="62" ry="22" opacity=".6" />
          <ellipse rx="68" ry="26" strokeDasharray="2 4" opacity=".4" />
          <circle cx="-62" r="2.2" fill="currentColor" />
          <circle cx="62" r="1.8" fill="currentColor" />
        </g>
      </svg>
      <span className="hub">
        <img className="img" src={logo} alt="" />
      </span>
      {nodes.map(([name, src, x, y]) => (
        <span
          key={name}
          className={`satellite ${name}`}
          style={{ left: `${(x / 256) * 100}%`, top: `${(y / 160) * 100}%` }}
        >
          <img className="img" src={src} alt="" />
        </span>
      ))}
    </span>
  );
}
