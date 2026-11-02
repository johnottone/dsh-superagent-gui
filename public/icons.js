import { s } from './dom.js';

const RING = 'M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z';
const PATHS = {
  ticket: 'M1.5 3.5h13v3a1.5 1.5 0 0 0 0 3v3h-13v-3a1.5 1.5 0 0 0 0-3z M6 3.5v1.6 M6 7.2v1.6 M6 10.9v1.6',
  back: 'M9.5 3 4.5 8l5 5 M4.5 8h9',
  folder: 'M1.5 12.5v-9a1 1 0 0 1 1-1h3.4L7.4 4.5h6.1a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z',
  git: 'M5 2.5v7 M5 13.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M11 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M11 7c0 2.5-3 2.5-6 3.2',
  sliders: 'M1.5 4.5h7.5 M12 4.5h2.5 M1.5 11.5h2.5 M7 11.5h7.5 M9 4.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0z M4 11.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0z',
  plus: 'M8 3v10 M3 8h10',
  up: 'M8 13V3.5 M3.5 8 8 3.5 12.5 8',
  check: 'M3 8.5 6.5 12 13 4.5',
  close: 'M4 4l8 8 M12 4l-8 8',
  chevron: 'M6 3.5 10.5 8 6 12.5',
  external: 'M6.5 3H3v10h10V9.5 M9 2.5h4.5V7 M13.5 2.5 7.5 8.5',
  offline: 'M2 2l12 12 M5 11.5a4 4 0 0 1 6-.2 M2.5 8.2a8 8 0 0 1 3-1.9 M9.8 6.2a8 8 0 0 1 3.7 2 M8 13.5v.1',
  answer: `${RING} M6.2 6.2a1.9 1.9 0 1 1 2.9 1.6c-.7.4-1.1.8-1.1 1.6 M8 11.5v.1`,
  review: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z M8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z',
  blocked: `${RING} M3.4 3.4l9.2 9.2`,
  failed: 'M8 2 15 14H1z M8 6.5V10 M8 12v.1',
  queued: `${RING} M8 4.5V8l2.5 1.5`,
  working: 'M8 1.5a6.5 6.5 0 1 1-6.5 6.5',
  idle: `${RING} M6.3 6v4 M9.7 6v4`,
  ended: `${RING} M5 8.3 7.2 10.5 11 5.8`,
};

export function icon(name, className = '') {
  return s('svg', { class: `icon ${className}`.trim(), viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false' },
    s('path', { d: PATHS[name] }));
}
